package collect

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/jask-aran/SubBench/client/py"
	"github.com/jask-aran/SubBench/client/store"
	"github.com/jask-aran/SubBench/client/usage"
)

// Memory is what one pass tells the next: times on the machine's monotonic clock, in
// seconds, and the last answer to a question asked at most once an hour.
type Memory struct {
	MeterNext, MeterBackoff, LastEpoch float64
	Deferred                           bool
	ProfileAt                          float64
	Profile                            json.RawMessage    `json:",omitempty"`
	Checked                            map[string]float64 // the last ccusage check, per provider
}

const (
	meterSpacing   = 120.0
	backoffFirst   = 300.0
	backoffMax     = 1800.0
	profileSpacing = 3600.0
	cachedMaxAge   = 3600.0
)

type deferred struct{ reason string }

func (d *deferred) Error() string { return d.reason }

func envOr(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

func getJSON(address string, headers map[string]string, credential, purpose string) (py.Value, error) {
	headers["Accept"] = "application/json"
	data, err := request(call{url: address, headers: headers, credential: credential, purpose: purpose})
	var status *StatusError
	if errors.As(err, &status) {
		return py.Value{}, &meterError{fmt.Sprintf("%s returned %d: %s", address, status.Code, clip(status.Body, 300)), status.Code}
	} else if err != nil {
		return py.Value{}, fmt.Errorf("%s unreachable: %w", address, err)
	}
	value, err := py.Parse(data)
	if err != nil {
		return py.Value{}, fmt.Errorf("%s returned invalid JSON", address)
	}
	if value.Kind != py.Object {
		return py.Value{}, fmt.Errorf("%s returned something other than an object", address)
	}
	return value, nil
}

type meterError struct {
	text string
	code int
}

func (e *meterError) Error() string { return e.text }

func clip(text string, n int) string {
	if r := []rune(text); len(r) > n {
		return string(r[:n])
	}
	return text
}

// Entitlements reads a provider's quota meters.
func (m *Memory) Entitlements(provider string) ([]store.Window, error) {
	var rows []store.Window
	var err error
	if provider == "codex" {
		rows, err = codexMeter()
	} else {
		rows, err = m.claudeMeter()
	}
	// A plan the user declares fills in only where the provider named none.
	if plan := strings.TrimSpace(os.Getenv("SUBBENCH_PLAN_" + strings.ToUpper(provider))); plan != "" {
		for i := range rows {
			if rows[i].Plan == "" {
				rows[i].Plan = plan
			}
		}
	}
	return rows, err
}

func firstText(v py.Value, names ...string) string {
	for _, name := range names {
		if text := v.Get(name).Text(); strings.TrimSpace(text) != "" {
			return text
		}
	}
	return ""
}

// ---------------------------------------------------------------- Claude

func credentials() (py.Value, error) {
	path := os.Getenv("CLAUDE_CREDENTIALS")
	if path != "" {
		path = usage.Expand(path)
	} else {
		dir := strings.TrimSpace(strings.Split(os.Getenv("CLAUDE_CONFIG_DIR"), ",")[0])
		if dir == "" {
			dir = "~/.claude"
		}
		path = filepath.Join(usage.Expand(dir), ".credentials.json")
	}
	data, err := os.ReadFile(path)
	if err != nil && runtime.GOOS == "darwin" {
		data, _ = exec.Command("security", "find-generic-password", "-s", "Claude Code-credentials", "-w").Output()
	}
	if len(data) == 0 {
		return py.Value{}, fmt.Errorf("no Claude login at %s; sign in with `claude` first", path)
	}
	value, err := py.Parse(data)
	if err != nil {
		return py.Value{}, fmt.Errorf("cannot read the Claude login at %s", path)
	}
	oauth := value.Get("claudeAiOauth")
	if oauth.Get("accessToken").Text() == "" {
		return py.Value{}, errors.New("the Claude login has no OAuth access token; sign in with a Claude subscription")
	}
	return oauth, nil
}

func trimmed(v py.Value) string { return strings.TrimSpace(v.Text()) }

// claudeLogin is the stored Claude login, if it can still be used.
func claudeLogin() (py.Value, error) {
	oauth, err := credentials()
	if err != nil {
		return oauth, err
	}
	if expires := oauth.Get("expiresAt"); expires.IsNum() && expires.Num()/1000 < epoch() {
		return oauth, errors.New("the stored Claude login has expired; open Claude Code once to refresh it")
	}
	return oauth, nil
}

// claudeUsage is the usage response, with the plan and account the normaliser needs.
func (m *Memory) claudeUsage() (*py.Dict, error) {
	oauth, err := claudeLogin()
	if err != nil {
		return nil, err
	}
	headers := func() map[string]string {
		return map[string]string{"Authorization": "Bearer " + oauth.Get("accessToken").Text(), "anthropic-beta": "oauth-2025-04-20"}
	}
	answer, err := getJSON(envOr("CLAUDE_USAGE_URL", "https://api.anthropic.com/api/oauth/usage"), headers(), "claude", "claude quota")
	if err != nil {
		return nil, err
	}
	payload := answer.Any().(*py.Dict)
	missing := func(name string) bool { return answer.Get(name).Kind == py.Absent }
	for _, name := range []string{"subscriptionType", "rateLimitTier"} {
		if text := trimmed(oauth.Get(name)); text != "" && missing(name) {
			payload.Set(name, text)
		}
	}
	profile := m.claudeProfile(headers())
	stored := usage.ClaudeState().Get("oauthAccount")
	tier := trimmed(profile.Get("organization").Get("rate_limit_tier"))
	if tier == "" {
		tier = trimmed(stored.Get("organizationRateLimitTier"))
	}
	if tier != "" {
		payload.Set("organizationRateLimitTier", tier)
	}
	// The local id comes first: usage imports carry it, and a reading is priced only from an
	// import of its own account.
	account := usage.ActiveAccount("claude")
	if account == "" {
		account = trimmed(profile.Get("account").Get("uuid"))
	}
	if account != "" && missing("account_uuid") {
		payload.Set("account_uuid", account)
	}
	return payload, nil
}

func (m *Memory) claudeProfile(headers map[string]string) py.Value {
	known, _ := py.Parse(m.Profile)
	if len(m.Profile) > 0 && clock()-m.ProfileAt < profileSpacing {
		return known
	}
	value, err := getJSON(envOr("CLAUDE_PROFILE_URL", "https://api.anthropic.com/api/oauth/profile"), headers, "claude", "claude plan")
	if err != nil {
		return known
	}
	// Only what is read is remembered.
	m.ProfileAt = clock()
	m.Profile = py.Dumps(py.D("organization", py.D("rate_limit_tier", value.Get("organization").Get("rate_limit_tier").Any()),
		"account", py.D("uuid", value.Get("account").Get("uuid").Any())), py.Style{})
	return value
}

func epoch() float64 { return float64(time.Now().UnixMicro()) / 1e6 }

func (m *Memory) claudeMeter() ([]store.Window, error) {
	now := clock()
	if wait := m.MeterNext - now; wait > 0 {
		m.Deferred = true
		if cached := m.claudeCached(); len(cached) > 0 {
			return cached, nil
		}
		reason := "spacing"
		if m.MeterBackoff > 0 {
			reason = "rate-limit backoff"
		}
		return nil, &deferred{fmt.Sprintf("Claude meter next read in %s s (%s)", py.Fixed(wait, 0), reason)}
	}
	rows, err := m.readClaude()
	if err != nil {
		var status *meterError
		if errors.As(err, &status) && status.code == 429 {
			m.MeterBackoff = min(max(m.MeterBackoff*2, backoffFirst), backoffMax)
			m.MeterNext, m.Deferred = now+m.MeterBackoff, true
		}
		if cached := m.claudeCached(); len(cached) > 0 {
			return cached, nil
		}
		return nil, err
	}
	m.MeterBackoff, m.MeterNext, m.Deferred, m.LastEpoch = 0, now+meterSpacing, false, epoch()
	return rows, nil
}

func (m *Memory) readClaude() ([]store.Window, error) {
	if command := os.Getenv("SUBBENCH_CLAUDE_USAGE_COMMAND"); command != "" {
		var stderr strings.Builder
		reader := exec.Command("sh", "-c", command)
		reader.Stderr = &stderr
		out, err := reader.Output()
		if err != nil {
			if text := strings.TrimSpace(stderr.String()); text != "" {
				return nil, errors.New(text)
			}
			return nil, fmt.Errorf("Claude usage command failed: %w", err)
		}
		value, err := py.Parse(out)
		if err != nil {
			return nil, err
		}
		return claudeWindows(value), nil
	}
	payload, err := m.claudeUsage()
	if err != nil {
		return nil, err
	}
	return claudeWindows(reparse(payload)), nil
}

func reparse(d *py.Dict) py.Value {
	value, _ := py.Parse(py.Dumps(d, py.Style{}))
	return value
}

// claudeCached is the meter as Claude Code last fetched it, if that is newer than our last
// reading. It costs no request, so it fills the gaps between them.
func (m *Memory) claudeCached() []store.Window {
	state := usage.ClaudeState()
	cache := state.Get("cachedUsageUtilization")
	fetched := cache.Get("fetchedAtMs")
	if cache.Get("utilization").Kind != py.Object || !fetched.IsNum() {
		return nil
	}
	at := fetched.Num() / 1000
	age, active := epoch()-at, usage.ActiveAccount("claude")
	if at <= m.LastEpoch || age < -60 || age > cachedMaxAge || active == "" || cache.Get("accountUuid").Text() != active {
		return nil
	}
	payload := cache.Get("utilization").Any().(*py.Dict)
	payload.Set("account_uuid", active)
	signedIn := state.Get("oauthAccount")
	if tier := signedIn.Get("organizationRateLimitTier").Text(); tier != "" && payload.Get("organizationRateLimitTier") == nil {
		payload.Set("organizationRateLimitTier", tier)
	}
	// The tier alone can be one several plans share; the login says which plan this is.
	oauth, _ := credentials()
	if kind := trimmed(oauth.Get("subscriptionType")); kind != "" {
		payload.Set("subscriptionType", kind)
	} else if kind := trimmed(signedIn.Get("organizationType")); kind != "" {
		payload.Set("organizationType", kind)
	}
	m.LastEpoch = at
	stamp := py.ISO(time.UnixMicro(int64(math.RoundToEven(at * 1e6))).UTC())
	rows := claudeWindows(reparse(payload))
	for i := range rows {
		rows[i].Source, rows[i].Observed = "claude-code-cache", stamp
	}
	return rows
}

func claudePlan(payload py.Value) string {
	tier := firstText(payload, "organizationRateLimitTier", "rateLimitTier", "rate_limit_tier")
	if tier == "" {
		return firstText(payload, "subscription_type", "subscriptionType", "plan", "tier")
	}
	key := strings.TrimPrefix(tier, "default_claude_")
	if key != "ai" {
		return key
	}
	if kind := firstText(payload, "subscription_type", "subscriptionType"); kind != "" {
		return strings.TrimPrefix(kind, "claude_")
	}
	if kind := firstText(payload, "organization_type", "organizationType"); kind != "" {
		return strings.TrimPrefix(kind, "claude_")
	}
	return key
}

func minutes(n int64) *int64 { return &n }

func claudeWindows(payload py.Value) []store.Window {
	account := firstText(payload, "account_uuid", "accountUuid", "account_id", "accountId", "organization_uuid", "organizationUuid")
	base := store.Window{Provider: "claude", Source: "claude-oauth-usage", Account: account, Plan: claudePlan(payload)}
	var rows []store.Window
	for _, alias := range [][2]string{{"five_hour", "five_hour"}, {"fiveHour", "five_hour"}, {"seven_day", "weekly"},
		{"sevenDay", "weekly"}, {"weekly", "weekly"}} {
		value := payload.Get(alias[0])
		used, ok := value.First("utilization", "usedPercent").Float()
		if value.Kind != py.Object || !ok {
			continue
		}
		row := base
		row.Window, row.Used, row.Resets, row.Minutes = alias[1], used, resetTime(value.First("resets_at", "resetsAt")), minutes(300)
		if alias[1] == "weekly" {
			row.Minutes = minutes(10080)
		}
		rows = append(rows, row)
	}
	// One model's own weekly sub-limit. Its share of the weekly limit is what lets the
	// estimator take that model's quota back out of the weekly meter.
	shares := map[int64]float64{}
	for _, share := range payload.Get("weekly_scoped_shares").Items {
		index, ok := share.Get("limit_index").Integer()
		if percent := share.Get("allowance_percent_of_weekly"); ok && percent.IsNum() && percent.Num() > 0 {
			shares[index] = percent.Num()
		}
	}
	limits := payload.Get("limits")
	if limits.Kind != py.List {
		return rows
	}
	for i, limit := range limits.Items {
		if limit.Get("kind").Text() != "weekly_scoped" {
			continue
		}
		slug := store.ScopeSlug(limit.Get("scope").Get("model").Get("display_name").Text())
		percent := limit.Get("percent")
		if slug == "" || !percent.IsNum() {
			continue
		}
		row := base
		row.Window, row.Used, row.Resets, row.Minutes = "weekly_"+slug, percent.Num(), resetTime(limit.Get("resets_at")), minutes(10080)
		if share, ok := shares[int64(i)]; ok {
			row.Allowance = &share
		}
		rows = append(rows, row)
	}
	return rows
}

// resetTime is a reset to the nearest minute. Both providers' stable boundaries wander by
// seconds between reads, which would split one window into many.
func resetTime(v py.Value) string {
	if v.None() {
		return ""
	}
	if v.IsNum() {
		return epochTime(v.Num())
	}
	t, aware, ok := py.FromISO(v.String())
	if !ok {
		return v.String()
	}
	t = py.NearestMinute(t)
	if !aware {
		return t.Format("2006-01-02T15:04:05")
	}
	return py.ISO(t)
}

func epochTime(seconds float64) string {
	return py.ISO(py.NearestMinute(time.UnixMicro(int64(math.RoundToEven(seconds * 1e6))).UTC()))
}

// ---------------------------------------------------------------- Codex

func codexMeter() ([]store.Window, error) {
	account := usage.ActiveAccount("codex")
	payload, err := codexUsage()
	if err != nil {
		// Codex refreshes its own login, so it can answer when the stored one has expired.
		var fallback error
		if payload, fallback = codexAppServer(10 * time.Second); fallback != nil {
			return nil, fmt.Errorf("%w (and %v)", err, fallback)
		}
	}
	return codexWindows(payload, account), nil
}

// codexLogin is the stored ChatGPT login's tokens, if they can still be used.
func codexLogin() (py.Value, error) {
	path := usage.AuthFile()
	data, err := os.ReadFile(path)
	if err != nil {
		return py.Value{}, fmt.Errorf("no Codex login at %s; sign in with `codex login` first", path)
	}
	login, err := py.Parse(data)
	if err != nil {
		return py.Value{}, fmt.Errorf("cannot read the Codex login at %s", path)
	}
	tokens := login.Get("tokens")
	access := tokens.Get("access_token").Text()
	if access == "" {
		return py.Value{}, errors.New("the Codex login has no ChatGPT access token (an API-key login has no subscription quota)")
	}
	if expires, ok := usage.JWT(access).Get("exp").Float(); ok && expires < epoch() {
		return py.Value{}, errors.New("the stored Codex login has expired; run Codex once to refresh it")
	}
	return tokens, nil
}

func codexUsage() (py.Value, error) {
	tokens, err := codexLogin()
	if err != nil {
		return py.Value{}, err
	}
	headers := map[string]string{"Authorization": "Bearer " + tokens.Get("access_token").Text(), "User-Agent": "codex-cli", "OAI-Product-Sku": "codex"}
	if id := tokens.Get("account_id"); id.Truthy() {
		headers["ChatGPT-Account-ID"] = id.String()
	}
	answer, err := getJSON(envOr("SUBBENCH_CODEX_USAGE_URL", "https://chatgpt.com/backend-api/wham/usage"), headers, "codex", "codex quota")
	if err != nil {
		return py.Value{}, err
	}
	return whamToProtocol(answer, epoch())
}

func either(v py.Value, names ...string) py.Value {
	for _, name := range names {
		if found := v.Get(name); found.Truthy() {
			return found
		}
	}
	return py.Value{}
}

// whamToProtocol puts the backend's answer in the shape `codex app-server` gives.
func whamToProtocol(payload py.Value, now float64) (py.Value, error) {
	if protocol := either(payload, "rate_limits", "rateLimits"); protocol.Get("primary").Truthy() || protocol.Get("secondary").Truthy() {
		return reparse(py.D("rateLimits", protocol)), nil
	}
	details := either(payload, "rate_limit", "rateLimit")
	limits := &py.Dict{}
	if plan := either(payload, "plan_type", "planType"); plan.IsStr() {
		limits.Set("planType", plan.Text())
	}
	found := false
	for _, slot := range []string{"primary", "secondary"} {
		var window py.Value
		for _, name := range []string{slot + "_window", slot + "Window", slot} {
			if window = details.Get(name); window.Kind == py.Object {
				break
			}
		}
		used, ok := window.First("used_percent", "usedPercent").Float()
		if window.Kind != py.Object || !ok {
			continue
		}
		var length any
		if seconds := window.First("limit_window_seconds", "limitWindowSeconds"); seconds.Truthy() {
			n, _ := seconds.Float()
			length = int64(math.Ceil(n / 60))
		}
		reset := window.First("reset_at", "resetAt", "resetsAt").Any()
		if after, ok := window.Get("reset_after_seconds").Float(); reset == nil && ok {
			reset = now + after
		}
		limits.Set(slot, py.D("usedPercent", used, "windowDurationMins", length, "resetsAt", reset))
		found = true
	}
	if !found {
		return py.Value{}, errors.New("the Codex usage response carried no rate-limit windows")
	}
	return reparse(py.D("rateLimits", limits)), nil
}

func codexWindows(payload py.Value, account string) []store.Window {
	limits := payload
	if inner := payload.Get("rateLimits"); inner.Truthy() {
		limits = inner
	}
	plan := firstText(limits, "planType", "plan_type", "plan")
	var rows []store.Window
	seen := map[string]bool{}
	for _, name := range []string{"primary", "secondary"} {
		window := limits.Get(name)
		used, ok := window.Get("usedPercent").Float()
		if window.Kind != py.Object || !ok {
			continue
		}
		row := store.Window{Provider: "codex", Window: name, Used: used, Source: "codex-app-server", Account: account, Plan: plan}
		if length, ok := window.Get("windowDurationMins").Float(); ok {
			row.Minutes = minutes(int64(length))
			if *row.Minutes >= 240 && *row.Minutes <= 360 {
				row.Window = "five_hour"
			} else if *row.Minutes >= 6*24*60 {
				row.Window = "weekly"
			}
		}
		if at, ok := window.Get("resetsAt").Float(); ok {
			row.Resets = epochTime(at)
		}
		// Both meters can report one length. Only the second is renamed, so the series that
		// was already being recorded keeps its name.
		if seen[row.Window] {
			row.Window += "_" + name
		} else {
			seen[row.Window] = true
		}
		rows = append(rows, row)
	}
	return rows
}

// codexAppServer asks a local Codex install, and gives up when it does not answer: it runs
// inside the collection pass, which would otherwise stop with it.
func codexAppServer(timeout time.Duration) (py.Value, error) {
	if _, err := exec.LookPath("codex"); err != nil {
		return py.Value{}, errors.New("codex is not installed")
	}
	process := exec.Command("codex", "app-server")
	stdin, err := process.StdinPipe()
	if err != nil {
		return py.Value{}, err
	}
	stdout, err := process.StdoutPipe()
	if err != nil {
		return py.Value{}, err
	}
	if err := process.Start(); err != nil {
		return py.Value{}, err
	}
	defer func() {
		_ = process.Process.Signal(os.Interrupt)
		kill := time.AfterFunc(2*time.Second, func() { _ = process.Process.Kill() })
		_ = process.Wait()
		kill.Stop()
	}()
	type answer struct {
		value py.Value
		found bool
	}
	answers := make(chan answer, 1)
	go func() {
		lines := bufio.NewReader(stdout)
		for {
			line, err := lines.ReadBytes('\n')
			if value, bad := py.Parse(line); bad == nil {
				if id, ok := value.Get("id").Integer(); ok && id == 2 {
					answers <- answer{value.Get("result"), true}
					return
				}
			}
			if err != nil {
				answers <- answer{}
				return
			}
		}
	}()
	_, _ = io.WriteString(stdin, `{"method": "initialize", "id": 1, "params": {"clientInfo": {"name": "subbench", "title": "SubBench", "version": "`+Version+`"}, "capabilities": {}}}
{"method": "initialized", "params": {}}
{"method": "account/rateLimits/read", "id": 2}
`)
	select {
	case a := <-answers:
		if !a.found {
			return py.Value{}, errors.New("codex app-server ended before returning rate limits")
		}
		return a.value, nil
	case <-time.After(timeout):
		return py.Value{}, fmt.Errorf("codex app-server did not return rate limits within %.0f s", timeout.Seconds())
	}
}
