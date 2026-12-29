package collect

import (
	"fmt"
	"os"
	"strings"

	"github.com/jask-aran/SubBench/client/store"
	"github.com/jask-aran/SubBench/client/usage"
)

// Doctor says what this machine can measure and whether it is being sent. It makes no
// request. It reports false when nothing can be measured, or the last push failed.
func Doctor(db *store.DB) (string, bool, error) {
	var b strings.Builder
	line := func(status, name, format string, args ...any) {
		fmt.Fprintf(&b, "%-5s %-14s %s\n", status, name, fmt.Sprintf(format, args...))
	}
	latest := func(sql, provider string) (string, error) {
		at := "none yet"
		err := db.QueryRow(sql, provider).Scan(&at)
		return at, err
	}
	usable := 0
	for _, provider := range []string{"claude", "codex"} {
		login := claudeLogin
		if provider == "codex" {
			login = codexLogin
		}
		if _, err := login(); err != nil {
			line("warn", provider+" login", "%v", err)
		} else {
			usable++
			line("ok", provider+" login", "signed in")
		}
		if logs := len(usage.Discover(provider)); logs > 0 {
			line("ok", provider+" logs", "%d file(s)", logs)
		} else {
			line("warn", provider+" logs", "none in %s", strings.Join(usage.Roots(provider), ", "))
		}
		used, err := latest("SELECT COALESCE(MAX(COALESCE(last_seen_at, imported_at)), 'none yet') FROM imports WHERE provider = ?", provider)
		if err != nil {
			return "", false, err
		}
		quota, err := latest("SELECT COALESCE(MAX(observed_at), 'none yet') FROM entitlement_snapshots WHERE provider = ?", provider)
		if err != nil {
			return "", false, err
		}
		line("", provider+" latest", "usage %s, quota %s", used, quota)
	}
	good := usable > 0
	if !good {
		line("error", "logins", "no usable login, so nothing can be measured")
	}
	var last, next string
	_ = db.QueryRow("SELECT value FROM meta WHERE key = ?", shareKey).Scan(&last) // none yet is fine
	_ = db.QueryRow("SELECT value FROM meta WHERE key = ?", shareNext).Scan(&next)
	day, _, _ := strings.Cut(last, " ")
	switch until, reason, refused := strings.Cut(next, " "); {
	case !Sharing():
		line("ok", "sharing", "off")
	case refused:
		line("warn", "sharing", "the site refused the figures (%s); waiting until %s", reason, until)
	case last == "":
		line("ok", "sharing", "on, nothing sent yet: the first confirmed figure takes a few hours to a day of use")
	default:
		line("ok", "sharing", "last sent on %s", day)
	}
	for _, provider := range []string{"claude", "codex"} {
		if n := PeerCount(db, provider); n > 0 && Sharing() {
			line("ok", provider+" account", "%d other machine(s) on it; their spend is counted here too", n)
		}
	}
	if !Owner() {
		return b.String(), good, nil
	}
	rows, err := query(db, "SELECT COALESCE(last_pushed_at, 'not yet') AS at, last_error FROM push_state WHERE endpoint = ?", os.Getenv("SUBBENCH_PUSH_URL"))
	if err != nil {
		return "", false, err
	}
	switch {
	case len(rows) == 0:
		line("ok", "push", "configured for %s, nothing sent yet", PushHost())
	case rowValue(rows[0], "last_error") != nil:
		good = false
		line("error", "push", "%v", rowValue(rows[0], "last_error"))
	default:
		line("ok", "push", "last sent to %s at %v", PushHost(), rowValue(rows[0], "at"))
	}
	return b.String(), good, nil
}
