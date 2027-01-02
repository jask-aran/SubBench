package collect

import (
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jask-aran/SubBench/client/estimate"
	"github.com/jask-aran/SubBench/client/py"
	"github.com/jask-aran/SubBench/client/store"
)

// quietAfter is when a collector that has read no meter has probably stopped: it reads each
// meter at least every six hours, also on a machine that is not in use.
const quietAfter = 13 * time.Hour

func dollars(v float64) string {
	if v < 100 {
		return "$" + py.Fixed(v, 2)
	}
	text := py.Fixed(v, 0)
	for i := len(text) - 3; i > 0; i -= 3 {
		text = text[:i] + "," + text[i:]
	}
	return "$" + text
}

func ago(at, now time.Time) string {
	switch gone := now.Sub(at); {
	case gone < time.Minute:
		return "just now"
	case gone < 90*time.Minute:
		return fmt.Sprintf("%.0f min ago", gone.Minutes())
	case gone < 36*time.Hour:
		return fmt.Sprintf("%.0f h ago", gone.Hours())
	default:
		return fmt.Sprintf("%.0f days ago", gone.Hours()/24)
	}
}

// Status is what each plan is worth on this machine, and whether the collector still runs. It
// reads what the collector last computed, so it answers at once; refresh computes it again.
func Status(db *store.DB, refresh bool) (string, error) {
	now := store.Now().UTC()
	var made, payload string
	err := db.QueryRow("SELECT generated_at, payload FROM reports WHERE kind = 'value'").Scan(&made, &payload)
	if refresh || errors.Is(err, sql.ErrNoRows) {
		if _, err = estimate.Reports(db); err == nil {
			err = db.QueryRow("SELECT generated_at, payload FROM reports WHERE kind = 'value'").Scan(&made, &payload)
		}
	}
	if err != nil {
		return "", err
	}
	report, err := py.Parse([]byte(payload))
	if err != nil {
		return "", err
	}

	var b strings.Builder
	type limit struct{ product, window string }
	cells := map[limit]string{}
	var names []string
	open := map[string]string{}
	put := func(kind string, write func(row py.Value, key limit)) {
		for _, row := range report.Get(kind).Items {
			key := limit{row.Get("product").Text(), row.Get("window").Text()}
			if !slices.Contains(names, key.product) {
				names = append(names, key.product)
			}
			write(row, key)
		}
	}
	put("products_likely", func(row py.Value, key limit) {
		cells[key] = dollars(row.Get("lower_usd").Num()) + "–" + dollars(row.Get("upper_usd").Num())
	})
	put("products", func(row py.Value, key limit) { cells[key] = dollars(row.Get("estimate_usd").Num()) })
	put("products_open", func(row py.Value, key limit) {
		if key.window == store.Parent {
			open[key.product] = fmt.Sprintf("%s (%.0f%% measured)", dollars(row.Get("estimate_usd").Num()), row.Get("covered_quota_percent").Num())
		}
	})
	slices.Sort(names)
	if len(names) == 0 {
		b.WriteString("Nothing measured yet. The first figure takes a few hours to a day of use.\n")
	} else {
		width := len("API value of a full limit")
		for _, name := range names {
			width = max(width, len([]rune(name)))
		}
		or := func(text string) string {
			if text == "" {
				return "not yet"
			}
			return text
		}
		fmt.Fprintf(&b, "%-*s  %15s  %15s  %s\n", width, "API value of a full limit", "week", "5 hours", "this week")
		for _, name := range names {
			fmt.Fprintf(&b, "%-*s  %15s  %15s  %s\n", width, name, or(cells[limit{name, store.Parent}]), or(cells[limit{name, "five_hour"}]), or(open[name]))
		}
	}
	b.WriteString("\n")

	var newest sql.NullString
	if err := db.QueryRow("SELECT MAX(observed_at) FROM entitlement_snapshots").Scan(&newest); err != nil {
		return "", err
	}
	if at, _, ok := py.FromISO(newest.String); !ok {
		b.WriteString("collector  no meter read yet; `subbench doctor` says why\n")
	} else if now.Sub(at) > quietAfter {
		fmt.Fprintf(&b, "collector  STOPPED? It last read a meter %s; see `subbench service status`\n", ago(at, now))
	} else {
		fmt.Fprintf(&b, "collector  last read a meter %s\n", ago(at, now))
	}
	if at, _, ok := py.FromISO(made); ok {
		fmt.Fprintf(&b, "figures    computed %s; `--refresh` computes them now\n", ago(at, now))
	}
	var last, next string
	_ = db.QueryRow("SELECT value FROM meta WHERE key = ?", shareKey).Scan(&last) // none yet is fine
	_ = db.QueryRow("SELECT value FROM meta WHERE key = ?", shareNext).Scan(&next)
	day, _, _ := strings.Cut(last, " ")
	_, reason, refused := strings.Cut(next, " ")
	switch {
	case !Sharing():
		b.WriteString("sharing    off\n")
	case refused:
		fmt.Fprintf(&b, "sharing    the site refused the last figures (%s)\n", reason)
	case day == "":
		b.WriteString("sharing    on, nothing sent yet\n")
	default:
		fmt.Fprintf(&b, "sharing    on, last sent on %s\n", day)
	}
	return b.String(), nil
}
