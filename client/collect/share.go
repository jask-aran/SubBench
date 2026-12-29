package collect

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"maps"
	"math"
	rand2 "math/rand/v2"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/jask-aran/SubBench/client/py"
	"github.com/jask-aran/SubBench/client/store"
)

// A machine shares what each plan delivered here per week, in dollars, and the share of each
// model in percent. It sends no reading, time or token count that the site can read, and of the
// account only a hash (peers.go). worker/community.js pools the accounts.

const (
	shareWeeks = 5
	shareKey   = "share.sent" // meta: the day and digest of the last submission
	shareNext  = "share.next" // meta: when the site may be asked again, and what it said if it refused
)

func site() string { return envOr("SUBBENCH_SITE", "https://subbench.jask-aran.com") }

// Owner reports whether this machine also sends its full report to a site.
func Owner() bool { return os.Getenv("SUBBENCH_PUSH_URL") != "" }

// Sharing reports whether this machine submits its weekly figures. The file is read each time,
// so `subbench share off` also stops a collector that is already running.
func Sharing() bool {
	if os.Getenv("SUBBENCH_SHARE") == "off" || os.Getenv("SUBBENCH_OFFLINE") == "1" && os.Getenv("SUBBENCH_SITE") == "" {
		return false
	}
	text, _ := os.ReadFile(ConfigPath())
	on := true
	for _, pair := range ParseConfig(string(text)) {
		if pair[0] == "SUBBENCH_SHARE" {
			on = pair[1] != "off"
		}
	}
	return on
}

// machineKey is a random key this machine makes for itself. It stops others from changing what
// this machine sent, and says nothing about it.
func machineKey() (string, error) {
	path := filepath.Join(filepath.Dir(ConfigPath()), "machine.key")
	if data, err := os.ReadFile(path); err == nil && len(strings.TrimSpace(string(data))) == 64 {
		return strings.TrimSpace(string(data)), nil
	}
	random := make([]byte, 32)
	if _, err := rand.Read(random); err != nil {
		return "", err
	}
	key := hex.EncodeToString(random)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return "", err
	}
	return key, os.WriteFile(path, []byte(key+"\n"), 0o600)
}

// MachineID is how the site knows this machine: a hash of its key.
func MachineID() (string, error) {
	key, err := machineKey()
	sum := sha256.Sum256([]byte("subbench:machine:" + key))
	return hex.EncodeToString(sum[:16]), err
}

// PushToken proves which machine a full push is from.
func PushToken() (string, error) {
	if token := os.Getenv("SUBBENCH_PUSH_TOKEN"); token != "" {
		return token, nil
	}
	return machineKey()
}

func monday(day time.Time) string {
	return day.AddDate(0, 0, -(int(day.Weekday())+6)%7).Format("2006-01-02")
}

// sharedModels is each model's share of the tokens per provider and week, in whole percent.
func sharedModels(rows []any, oldest string) []any {
	type slot struct{ provider, week string }
	var order []slot
	tokens := map[slot]map[string]int64{}
	for _, item := range rows {
		row := reparse(item.(*py.Dict))
		at, _, dated := py.FromISO(row.Get("resets_at").Text())
		count, ok := row.Get("total_tokens").Integer()
		// The weekly windows hold the shorter ones.
		if !dated || !ok || row.Get("window").Text() != store.Parent {
			continue
		}
		// By the start of the window, as the figures are. An open one resets in a later week.
		key := slot{row.Get("provider").Text(), monday(at.UTC().AddDate(0, 0, -7))}
		if key.week < oldest {
			continue
		}
		if tokens[key] == nil {
			tokens[key] = map[string]int64{}
			order = append(order, key)
		}
		tokens[key][row.Get("model").Text()] += count
	}
	out := []any{}
	for _, key := range order {
		total := int64(0)
		for _, count := range tokens[key] {
			total += count
		}
		share := &py.Dict{}
		for _, model := range slices.Sorted(maps.Keys(tokens[key])) {
			if percent := int64(math.Round(100 * float64(tokens[key][model]) / float64(total))); percent > 0 {
				share.Set(model, percent)
			}
		}
		out = append(out, py.D("provider", key.provider, "week", key.week, "share", share))
	}
	return out
}

// Shared is the submission: per week, the confirmed value of each plan's limits and the share
// of each model.
func Shared(reports *py.Dict) *py.Dict {
	history := reports.Get("history").(*py.Dict)
	type limit struct{ provider, plan, window, week string }
	type total struct {
		usd     float64
		windows int64
	}
	var order []limit
	totals := map[limit]*total{}
	oldest := store.Now().UTC().AddDate(0, 0, -7*shareWeeks).Format("2006-01-02")
	series, _ := history.Get("product_series").([]any)
	for _, item := range series {
		row := reparse(item.(*py.Dict))
		day, err := time.Parse("2006-01-02", row.Get("period_start").Text())
		usd, ok := row.Get("estimate_usd").Float()
		windows, counted := row.Get("window_count").Integer()
		if err != nil || !ok || !counted || row.Get("plan").Text() == "" {
			continue
		}
		week := monday(day)
		if week < oldest {
			continue
		}
		key := limit{row.Get("provider").Text(), row.Get("plan").Text(), row.Get("window").Text(), week}
		if totals[key] == nil {
			totals[key] = &total{}
			order = append(order, key)
		}
		totals[key].usd += float64(usd * float64(windows))
		totals[key].windows += windows
	}
	rows := []any{}
	for _, key := range order {
		t := totals[key]
		rows = append(rows, py.D("provider", key.provider, "plan", key.plan, "window", key.window, "week", key.week,
			"estimate_usd", math.Round(t.usd/float64(t.windows)*100)/100, "windows", t.windows))
	}
	models, _ := reports.Get("models").(*py.Dict).Get("models").([]any)
	return py.D("schema_version", 1, "estimates", rows, "models", sharedModels(models, oldest))
}

func submit(body *py.Dict) (py.Value, error) {
	key, err := machineKey()
	if err != nil {
		return py.Value{}, err
	}
	answer, err := request(call{url: site() + "/submit", purpose: "share", method: "POST", credential: "push", timeout: 30 * time.Second,
		body: py.Dumps(body, py.Style{}), headers: map[string]string{"Content-Type": "application/json", "Authorization": "Bearer " + key}})
	if err != nil {
		return py.Value{}, err
	}
	value, _ := py.Parse(answer) // an answer without the fields says nothing, which is fine
	return value, nil
}

// waitAfter is how long to leave the site alone after a refusal. It says so itself when its
// daily limit is used up. Cloudflare answers for it when the limit on requests is, and that
// starts again at 00:00 UTC. The random part keeps the machines from all returning at once.
func waitAfter(refused *StatusError, now time.Time) time.Duration {
	wait := refused.After
	switch {
	case wait > 0:
	case refused.Code >= 500:
		wait = time.Hour // a fault, not a limit
	case refused.Code == 429:
		wait = now.Truncate(24 * time.Hour).Add(24 * time.Hour).Sub(now)
	default:
		wait = 24 * time.Hour // the submission itself was not accepted
	}
	return min(wait, 7*24*time.Hour) + rand2.N(time.Hour)
}

// Share submits when something changed and the site is ready for it. A machine with nothing new
// asks once a day whether another machine has joined its account, and one that has such a peer
// asks each time, for the peer's spend.
func Share(db *store.DB, reports *py.Dict) (string, error) {
	now := store.Now().UTC()
	var last, next string
	_ = db.QueryRow("SELECT value FROM meta WHERE key = ?", shareKey).Scan(&last) // none yet is fine
	_ = db.QueryRow("SELECT value FROM meta WHERE key = ?", shareNext).Scan(&next)
	day, sent, _ := strings.Cut(last, " ")
	until, _, _ := strings.Cut(next, " ")
	if now.Format(time.RFC3339) < until {
		return "", nil
	}
	body := Shared(reports)
	rows := body.Get("estimates").([]any)
	digest := fmt.Sprintf("%x", sha256.Sum256(py.Dumps(body, py.Style{})))[:16]
	spend, err := addAccounts(db, body)
	if err != nil {
		return "", err
	}
	peers := PeerCount(db, "claude") + PeerCount(db, "codex")
	if len(rows) == 0 && len(body.Get("accounts").(*py.Dict).Keys) == 0 ||
		sent == digest && day == now.Format("2006-01-02") && peers == 0 {
		return "", nil
	}
	answer, err := submit(body)
	seconds, _ := answer.Get("next_after").Integer()
	wait := time.Duration(seconds) * time.Second
	reason := ""
	var refused *StatusError
	if errors.As(err, &refused) {
		wait, reason = waitAfter(refused, now), fmt.Sprintf(" HTTP %d: %s", refused.Code, clip(refused.Body, 80))
	} else if err != nil {
		return "", err // no answer: the next refresh tries again
	} else if saved := errors.Join(store.SetMeta(db, shareKey, now.Format("2006-01-02")+" "+digest), receivePeers(db, answer, spend)); saved != nil {
		return "", saved
	} else if peers == 0 && PeerCount(db, "claude")+PeerCount(db, "codex") > 0 {
		wait = 0 // a machine joined the account, and it needs this one's spend
	}
	at := now.Add(wait).Format(time.RFC3339)
	if saved := store.SetMeta(db, shareNext, at+reason); saved != nil {
		return "", errors.Join(err, saved)
	}
	if err != nil {
		return "", fmt.Errorf("%w; waiting until %s", err, at)
	}
	return fmt.Sprintf("shared %d weekly figure(s)", len(rows)), nil
}

// SharePreview is the submission, and in words the part of it that is encrypted.
func SharePreview(db *store.DB, reports *py.Dict) (string, error) {
	body := Shared(reports)
	if _, err := addAccounts(db, body); err != nil {
		return "", err
	}
	if i := slices.Index(body.Keys, "usage"); i >= 0 {
		body = &py.Dict{Keys: slices.Delete(body.Keys, i, i+1), Vals: slices.Delete(body.Vals, i, i+1)}
	}
	text := string(py.Dumps(body, py.Style{})) + "\n"
	for _, provider := range []string{"claude", "codex"} {
		if n := PeerCount(db, provider); n > 0 {
			text += fmt.Sprintf("Also, for the %d other machine(s) on this %s account: the dollars per hour and model, encrypted so that the site cannot read them.\n", n, provider)
		}
	}
	return text, nil
}

// ShareAgain forgets the last submission, which the site may have deleted.
func ShareAgain(db *store.DB) error {
	forget := []string{shareKey, shareNext, usageKey + "claude", usageKey + "codex"}
	var failed error
	for _, key := range forget {
		failed = errors.Join(failed, store.SetMeta(db, key, ""))
	}
	return failed
}

// StopSharing turns sharing off and has the site delete what this machine sent.
func StopSharing() error {
	off := "off"
	if err := WriteConfig("SUBBENCH_SHARE", &off); err != nil {
		return err
	}
	if _, err := submit(py.D("schema_version", 1, "estimates", []any{})); err != nil {
		return fmt.Errorf("sharing is off, but the site did not confirm the deletion (%w). Run this again to retry. It deletes a silent machine after five weeks", err)
	}
	return nil
}
