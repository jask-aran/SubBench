package collect

import (
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"slices"
	"strings"
	"time"

	"github.com/jask-aran/SubBench/client/estimate"
	"github.com/jask-aran/SubBench/client/py"
	"github.com/jask-aran/SubBench/client/store"
	"github.com/jask-aran/SubBench/client/usage"
)

// Runners are the ways to read usage: the built-in reader, or ccusage through a package runner.
var Runners = map[string][]string{"native": nil, "npx": {"npx", "--yes", "ccusage@latest"}, "bunx": {"bunx", "ccusage"},
	"pnpm": {"pnpm", "dlx", "ccusage"}}

const (
	ccusageTimeout    = 120 * time.Second
	ccusageCheckEvery = 3600.0
)

// Pass is one collection pass: what it works on, and what it remembers for the next.
type Pass struct {
	DB     *store.DB
	Runner string
	Memory Memory
	Reader func(provider string) *usage.Reader
	Emit   func(message string)
}

func (p *Pass) say(format string, args ...any) {
	p.Emit(store.Stamp() + " " + fmt.Sprintf(format, args...))
}

// Collect records one provider's usage and quota.
func (p *Pass) Collect(provider string) bool {
	account := usage.ActiveAccount(provider)
	var messages []string
	add := func(format string, args ...any) { messages = append(messages, fmt.Sprintf(format, args...)) }
	good := true
	if p.Runner == "native" {
		good = p.collectLogs(provider, account, add)
	} else {
		command := append(slices.Clone(Runners[p.Runner]), provider, "daily", "--json")
		good = p.collectCcusage(provider, account, command, 0, add)
	}

	windows, err := p.Memory.Entitlements(provider)
	if err == nil {
		observed := store.Stamp()
		var moves []string
		if moves, err = store.PlanMoves(p.DB, windows); err == nil {
			messages = append(messages, moves...)
			err = store.SaveEntitlements(p.DB, windows, observed)
		}
	}
	var wait *deferred
	switch {
	case errors.As(err, &wait):
		add("entitlement deferred: %v", err)
	case err != nil:
		add("entitlement unavailable: %v", err)
	default:
		from := ""
		if slices.ContainsFunc(windows, func(w store.Window) bool { return w.Source == "claude-code-cache" }) {
			from = " from Claude Code's cached meter"
		}
		add("entitlement %d window(s)%s", len(windows), from)
	}

	if account != "" && provider == "codex" {
		known := usage.LookupAccount(account)
		if err := store.UpsertAccount(p.DB, known); err != nil {
			add("account not saved: %v", err)
		}
		switch {
		case known.Email != "":
			add("account %s", known.Email)
		case known.Alias != "":
			add("account %s", known.Alias)
		default:
			add("account %s", account)
		}
	}
	p.say("%s: %s", provider, strings.Join(messages, "; "))
	return good
}

func (p *Pass) collectLogs(provider, account string, add func(string, ...any)) bool {
	reader := p.Reader(provider)
	result := reader.Read()
	raw := py.Dumps(result.Report, py.Style{Compact: true, SortKeys: true})
	report, err := py.Parse(raw)
	if err != nil {
		add("usage error: %v", err)
		return false
	}
	err = func() error {
		if result.Days == 0 {
			add("usage: no local sessions yet")
		} else {
			rows, err := usage.Normalise(report, provider)
			if err != nil {
				return err
			}
			id, count, created, err := store.SaveImport(p.DB, raw, result.Report, rows, provider, "daily", "subbench "+provider+" logs", account)
			if err != nil {
				return err
			}
			add("usage %s import %d (%d rows)", recorded(created), id, count)
		}
		hours, err := store.SaveHourly(p.DB, provider, account, result.Hours)
		if err != nil {
			return err
		}
		if hours > 0 {
			add("%d hour(s) updated", hours)
		}
		if unknown := reader.Prices.UnknownNames(); len(unknown) > 0 {
			add("no price for %s", strings.Join(unknown, ", "))
		}
		return nil
	}()
	if err != nil {
		add("usage error: %v", err)
		return false
	}
	p.checkCcusage(provider, report, add)
	if provider == "codex" {
		if changed, err := p.attributeOpenCode(reader, result.Shared, account); err != nil {
			add("OpenCode history mapping failed: %v", err)
		} else if changed > 0 {
			add("OpenCode history mapped to %d reading(s)", changed)
		}
	}
	return true
}

func recorded(created bool) string {
	if created {
		return "recorded"
	}
	return "unchanged"
}

// ---------------------------------------------------------------- ccusage

func ccusage() string {
	if value, set := os.LookupEnv("SUBBENCH_CCUSAGE"); set {
		switch strings.ToLower(value) {
		case "off", "0", "false", "no":
			return ""
		}
		if info, err := os.Stat(value); err != nil || !info.Mode().IsRegular() || info.Mode()&0o111 == 0 {
			return ""
		}
		return value
	}
	path, err := exec.LookPath("ccusage")
	if err != nil {
		return ""
	}
	return path
}

func runCcusage(command []string, timeout time.Duration) ([]byte, error) {
	ctx, cancel := context.WithCancel(context.Background())
	if timeout > 0 {
		ctx, cancel = context.WithTimeout(ctx, timeout)
	}
	defer cancel()
	var stderr strings.Builder
	process := exec.CommandContext(ctx, command[0], command[1:]...)
	process.Stderr = &stderr
	out, err := process.Output()
	if err != nil {
		if text := strings.TrimSpace(stderr.String()); text != "" {
			return nil, errors.New(text)
		}
		var exit *exec.ExitError
		if errors.As(err, &exit) && ctx.Err() == nil {
			return nil, fmt.Errorf("ccusage exited with status %d", exit.ExitCode())
		}
		return nil, fmt.Errorf("ccusage did not finish: %w", err)
	}
	return out, nil
}

// checkCcusage compares our token counts with an installed ccusage, at most hourly. Only the
// outcome is kept: a second import would alternate the source of prices.
func (p *Pass) checkCcusage(provider string, report py.Value, add func(string, ...any)) {
	command := ccusage()
	now := clock()
	if last, ok := p.Memory.Checked[provider]; command == "" || ok && now-last < ccusageCheckEvery {
		return
	}
	if p.Memory.Checked == nil {
		p.Memory.Checked = map[string]float64{}
	}
	p.Memory.Checked[provider] = now
	at, days, differing := store.Stamp(), 0, []string{}
	out, err := runCcusage([]string{command, provider, "daily", "--json", "--offline"}, ccusageTimeout)
	if err == nil {
		var other py.Value
		if other, err = py.Parse(out); err == nil {
			days, differing, err = usage.CompareDaily(report, other)
		}
	}
	var failure any
	if err != nil {
		line, _, _ := strings.Cut(strings.TrimSpace(err.Error()), "\n")
		failure, days, differing = clip(line, 300), 0, []string{}
	}
	text := py.Dumps(py.D("at", at, "version", nil, "days", days, "differing", differing, "error", failure), py.Style{})
	if saved := store.SetMeta(p.DB, "ccusage.check."+provider, string(text)); saved != nil && failure == nil {
		failure = saved.Error()
	}
	switch {
	case failure != nil:
		add("ccusage check failed: %v", failure)
	case len(differing) > 0:
		add("ccusage differs on %d day(s): %s", len(differing), strings.Join(differing[:min(3, len(differing))], ", "))
	default:
		add("ccusage agrees (%d days)", days)
	}
}

// collectCcusage records ccusage's own report. It has returned fewer days than it did a
// moment before, so a report that lost days is asked for again, twice at most.
func (p *Pass) collectCcusage(provider, account string, command []string, timeout time.Duration, add func(string, ...any)) bool {
	var out []byte
	var payload py.Value
	var rows []usage.Row
	read := func() error {
		fresh, err := runCcusage(command, timeout)
		if err != nil {
			return err
		}
		if payload, err = py.Parse(fresh); err != nil {
			return err
		}
		out = fresh
		rows, err = usage.Normalise(payload, provider)
		return err
	}
	if err := read(); err != nil {
		add("usage error: %v", err)
		return false
	}
	for attempt := 0; ; attempt++ {
		dropped, err := store.DroppedPeriods(p.DB, provider, account, rows)
		if err != nil || dropped == 0 {
			break
		}
		if attempt == 2 {
			add("ccusage still short after retries; storing anyway")
			break
		}
		add("retrying, ccusage dropped %d period(s)", dropped)
		if err := read(); err != nil {
			add("usage error: %v", err)
			return false
		}
	}
	id, count, created, err := store.SaveImport(p.DB, out, payload, rows, provider, "daily", strings.Join(command, " "), account)
	if err != nil {
		add("usage error: %v", err)
		return false
	}
	add("usage %s import %d (%d rows)", recorded(created), id, count)
	return true
}

// ---------------------------------------------------------------- OpenCode history

// attributeOpenCode adds OpenCode's spend to the Codex readings taken before OpenCode was
// read, once per account.
func (p *Pass) attributeOpenCode(reader *usage.Reader, events []usage.Event, account string) (int, error) {
	key := "opencode.codex.cutover." + account
	var known int
	if err := p.DB.QueryRow("SELECT COUNT(*) FROM meta WHERE key = ?", key).Scan(&known); err != nil || known > 0 || len(events) == 0 {
		return 0, err
	}
	cutover := store.Stamp()
	type spend struct {
		at   int64
		cost float64
	}
	byDay := map[string][]spend{}
	var days []string
	for _, e := range events {
		if cost := reader.EventCost(e); cost > 0 {
			day := time.UnixMilli(e.Millis).Local().Format("2006-01-02")
			if byDay[day] == nil {
				days = append(days, day)
			}
			byDay[day] = append(byDay[day], spend{e.Millis, cost})
		}
	}
	for _, items := range byDay {
		slices.SortFunc(items, func(a, b spend) int {
			if a.at != b.at {
				return int(a.at - b.at)
			}
			return int(math.Copysign(1, a.cost-b.cost))
		})
		total := 0.0
		for i := range items {
			total += items[i].cost
			items[i].cost = total // the day's spend up to here
		}
	}
	rows, err := p.DB.Query(`SELECT observed_at, window,
		COALESCE(DATE(resets_at, '-' || COALESCE(duration_minutes, CASE window WHEN 'five_hour' THEN 300 ELSE 10080 END) || ' minutes', 'localtime'), ''),
		COALESCE(DATE(resets_at, 'localtime'), '9999') FROM entitlement_snapshots
		WHERE provider = 'codex' AND account_id IS ? AND observed_at < ? ORDER BY observed_at`, nullable(account), cutover)
	if err != nil {
		return 0, err
	}
	type adjustment struct {
		window, observed string
		cost             float64
	}
	var found []adjustment
	for rows.Next() {
		var observed, window, start, end string
		if err := rows.Scan(&observed, &window, &start, &end); err != nil {
			rows.Close()
			return 0, err
		}
		at, _, ok := py.FromISO(strings.TrimSpace(observed))
		if !ok {
			continue
		}
		total := 0.0
		for _, day := range days {
			if day < start || day > end {
				continue
			}
			items := byDay[day]
			n, _ := slices.BinarySearchFunc(items, py.Millis(at)+1, func(s spend, t int64) int { return int(s.at - t) })
			if n > 0 {
				total += items[n-1].cost
			}
		}
		if total > 0 {
			found = append(found, adjustment{window, observed, total})
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}
	changed := 0
	for _, a := range found {
		did, err := store.Adjust(p.DB, a.window, a.observed, account, a.cost)
		if err != nil {
			return changed, err
		}
		if did {
			changed++
		}
	}
	return changed, store.SetMeta(p.DB, key, cutover)
}

func nullable(text string) any {
	if text == "" {
		return nil
	}
	return text
}

// ---------------------------------------------------------------- derive and push

// Refresh derives the measurements again, then sends them if there is anywhere to send them.
// Neither failure stops collection: the database stays the source of truth.
func (p *Pass) Refresh() {
	reports, err := estimate.Reports(p.DB)
	if err != nil {
		p.say("derive failed: %v", err)
		return
	}
	if Sharing() {
		if message, err := Share(p.DB, reports.Get("history").(*py.Dict)); err != nil {
			p.say("share failed: %v", err)
		} else if message != "" {
			p.say("%s", message)
		}
	}
	if !Owner() {
		return
	}
	endpoint := os.Getenv("SUBBENCH_PUSH_URL")
	token, err := PushToken()
	if err != nil {
		p.say("push failed: %v", err)
		return
	}
	result, err := Push(p.DB, endpoint, token, reports)
	if err != nil {
		p.say("push failed: %v", err)
	} else if result.Readings+result.Usage > 0 || !result.Drained {
		p.say("push: %s", result.Message)
	}
}

// RetryIn is how long until a deferred or refused meter may be read again, and false when
// there is nothing to wait for. The next log change can be hours away, in another window.
func (p *Pass) RetryIn(provider string) (float64, bool) {
	if provider != "claude" || !p.Memory.Deferred {
		return 0, false
	}
	return max(p.Memory.MeterNext-clock(), 0), true
}
