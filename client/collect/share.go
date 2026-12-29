package collect

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/jask-aran/SubBench/client/py"
	"github.com/jask-aran/SubBench/client/store"
)

// A machine shares one thing: what each plan delivered here per week, in dollars. It sends no
// account, reading, time or model. worker/community.js pools the machines.

const (
	shareWeeks = 5
	shareKey   = "share.sent" // meta: the day and digest of the last submission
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

// Shared is the submission: the confirmed value of each plan's limits, one row per week.
func Shared(history *py.Dict) *py.Dict {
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
		week := day.AddDate(0, 0, -(int(day.Weekday())+6)%7).Format("2006-01-02")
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
	return py.D("schema_version", 1, "estimates", rows)
}

func submit(body *py.Dict) error {
	key, err := machineKey()
	if err != nil {
		return err
	}
	_, err = request(call{url: site() + "/submit", purpose: "share", method: "POST", credential: "push", timeout: 30 * time.Second,
		body: py.Dumps(body, py.Style{}), headers: map[string]string{"Content-Type": "application/json", "Authorization": "Bearer " + key}})
	return err
}

// Share submits the weekly figures, at most once a day and only when there is something new. A
// machine with nothing new says so once a week, or the site would forget it.
func Share(db *store.DB, history *py.Dict) (string, error) {
	body := Shared(history)
	rows := body.Get("estimates").([]any)
	if len(rows) == 0 {
		return "", nil
	}
	now := store.Now().UTC()
	today, digest := now.Format("2006-01-02"), fmt.Sprintf("%x", sha256.Sum256(py.Dumps(body, py.Style{})))[:16]
	var last string
	_ = db.QueryRow("SELECT value FROM meta WHERE key = ?", shareKey).Scan(&last) // none yet is fine
	day, sent, _ := strings.Cut(last, " ")
	if day == today || sent == digest && day > now.AddDate(0, 0, -7).Format("2006-01-02") {
		return "", nil
	}
	err := submit(body)
	var refused *StatusError
	if errors.As(err, &refused) {
		digest = "refused" // the site answered, so ask again tomorrow and not in half an hour
	} else if err != nil {
		return "", err
	}
	if saved := store.SetMeta(db, shareKey, today+" "+digest); saved != nil {
		return "", errors.Join(err, saved)
	}
	return fmt.Sprintf("shared %d weekly figure(s)", len(rows)), err
}

// ShareAgain forgets the last submission, which the site may have deleted.
func ShareAgain(db *store.DB) error { return store.SetMeta(db, shareKey, "") }

// StopSharing turns sharing off and has the site delete what this machine sent.
func StopSharing() error {
	off := "off"
	if err := WriteConfig("SUBBENCH_SHARE", &off); err != nil {
		return err
	}
	if err := submit(py.D("schema_version", 1, "estimates", []any{})); err != nil {
		return fmt.Errorf("sharing is off, but the site did not confirm the deletion (%w). Run this again to retry. It deletes a silent machine after five weeks", err)
	}
	return nil
}
