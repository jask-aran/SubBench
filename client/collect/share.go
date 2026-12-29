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
// model in percent. It sends no account, reading, time or token count. worker/community.js
// pools the machines.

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

// submit sends a submission. The site answers with how long to wait before the next one.
func submit(body *py.Dict) (time.Duration, error) {
	key, err := machineKey()
	if err != nil {
		return 0, err
	}
	answer, err := request(call{url: site() + "/submit", purpose: "share", method: "POST", credential: "push", timeout: 30 * time.Second,
		body: py.Dumps(body, py.Style{}), headers: map[string]string{"Content-Type": "application/json", "Authorization": "Bearer " + key}})
	if err != nil {
		return 0, err
	}
	value, _ := py.Parse(answer)
	seconds, _ := value.Get("next_after").Integer()
	return time.Duration(seconds) * time.Second, nil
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

// Share submits the weekly figures when something changed and the site is ready for them. A
// machine with nothing new says so once a week, or the site would forget it.
func Share(db *store.DB, reports *py.Dict) (string, error) {
	body := Shared(reports)
	rows := body.Get("estimates").([]any)
	if len(rows) == 0 {
		return "", nil
	}
	now := store.Now().UTC()
	digest := fmt.Sprintf("%x", sha256.Sum256(py.Dumps(body, py.Style{})))[:16]
	var last, next string
	_ = db.QueryRow("SELECT value FROM meta WHERE key = ?", shareKey).Scan(&last) // none yet is fine
	_ = db.QueryRow("SELECT value FROM meta WHERE key = ?", shareNext).Scan(&next)
	day, sent, _ := strings.Cut(last, " ")
	until, _, _ := strings.Cut(next, " ")
	if now.Format(time.RFC3339) < until || sent == digest && day > now.AddDate(0, 0, -7).Format("2006-01-02") {
		return "", nil
	}
	wait, err := submit(body)
	reason := ""
	var refused *StatusError
	if errors.As(err, &refused) {
		wait, reason = waitAfter(refused, now), fmt.Sprintf(" HTTP %d: %s", refused.Code, clip(refused.Body, 80))
	} else if err != nil {
		return "", err // no answer: the next refresh tries again
	} else if saved := store.SetMeta(db, shareKey, now.Format("2006-01-02")+" "+digest); saved != nil {
		return "", saved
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

// ShareAgain forgets the last submission, which the site may have deleted.
func ShareAgain(db *store.DB) error {
	return errors.Join(store.SetMeta(db, shareKey, ""), store.SetMeta(db, shareNext, ""))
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
