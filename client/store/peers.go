package store

import (
	"database/sql"
	"math"
	"slices"
	"strings"
	"time"

	"github.com/jask-aran/SubBench/client/py"
)

// Machines that use one account share its quota, and each sees only its own spend. A peer is
// another machine on this account. Its hourly spend comes through the site, which cannot read
// it (collect/peers.go), and is added to each reading here. Every machine then estimates from
// the account's whole spend.

// Spend is one model's cost in one UTC hour, in cents.
type Spend struct {
	Hour  int64 // hours since 1970
	Model string
	Cents int64
}

const hourLayout = "2006-01-02T15:04:05-07:00"

func cents(usd float64) int64 { return int64(math.Round(usd * 100)) }

// OwnSpend is this machine's hourly spend on an account since an hour.
func OwnSpend(db *DB, provider, account string, since int64) ([]Spend, error) {
	rows, err := db.Query("SELECT hour, model, cost_usd FROM usage_hourly WHERE provider = ? AND account_id = ? AND hour >= ? ORDER BY hour, model",
		provider, account, time.Unix(since*3600, 0).UTC().Format(hourLayout))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Spend
	for rows.Next() {
		var hour, model string
		var cost float64
		if err := rows.Scan(&hour, &model, &cost); err != nil {
			return nil, err
		}
		if at, err := time.Parse(hourLayout, hour); err == nil && cents(cost) > 0 {
			out = append(out, Spend{at.Unix() / 3600, model, cents(cost)})
		}
	}
	return out, rows.Err()
}

// SavePeer replaces what is known of a peer from the first hour it sent. Earlier hours stay:
// a peer sends only its last weeks.
func SavePeer(db *DB, provider, account, machine string, from int64, spend []Spend) error {
	return db.Tx(func(tx *sql.Tx) error {
		if _, err := tx.Exec("DELETE FROM peer_usage WHERE provider = ? AND account_id = ? AND machine = ? AND hour >= ?",
			provider, account, machine, from); err != nil {
			return err
		}
		for _, s := range spend {
			if _, err := tx.Exec("INSERT OR REPLACE INTO peer_usage (provider, account_id, machine, hour, model, cents) VALUES (?, ?, ?, ?, ?, ?)",
				provider, account, machine, s.Hour, s.Model, s.Cents); err != nil {
				return err
			}
		}
		return nil
	})
}

func matches(model, scope string) bool {
	return strings.Contains("-"+strings.ToLower(model)+"-", "-"+strings.ReplaceAll(scope, "_", "-")+"-")
}

// timeline is spend that adds up over the hours.
type timeline struct {
	hours []int64
	total []float64 // up to the start of each hour, and one more: the end of the last
}

func newTimeline(byHour map[int64]float64) timeline {
	t := timeline{total: []float64{0}}
	for hour := range byHour {
		t.hours = append(t.hours, hour)
	}
	slices.Sort(t.hours)
	for i, hour := range t.hours {
		t.total = append(t.total, t.total[i]+byHour[hour])
	}
	return t
}

// at is the spend before a moment, taking an hour's spend as even over the hour.
func (t timeline) at(moment float64) float64 {
	hour := moment / 3600
	i, found := slices.BinarySearch(t.hours, int64(math.Floor(hour)))
	if !found {
		return t.total[i]
	}
	return t.total[i] + float64((t.total[i+1]-t.total[i])*(hour-math.Floor(hour)))
}

type series struct{ provider, account, scope string } // scope "" is every model, "*" every scoped one

// peerSpend is what the peers spent, per account and scope. An hour and model whose cost is
// the same to the cent here or on another peer is the same log, copied between the machines,
// and counts once.
func peerSpend(db *DB, scopes []string) (map[series]timeline, error) {
	rows, err := db.Query("SELECT provider, account_id, hour, model, cents FROM peer_usage GROUP BY provider, account_id, hour, model, cents")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type slot struct {
		provider, account, model string
		hour, cents              int64
	}
	var found []slot
	accounts := map[[2]string]bool{}
	for rows.Next() {
		var s slot
		if err := rows.Scan(&s.provider, &s.account, &s.hour, &s.model, &s.cents); err != nil {
			return nil, err
		}
		found = append(found, s)
		accounts[[2]string{s.provider, s.account}] = true
	}
	if err := rows.Err(); err != nil || len(found) == 0 {
		return nil, err
	}
	own := map[slot]bool{}
	for account := range accounts {
		spend, err := OwnSpend(db, account[0], account[1], 0)
		if err != nil {
			return nil, err
		}
		for _, s := range spend {
			own[slot{account[0], account[1], s.Model, s.Hour, s.Cents}] = true
		}
	}
	byHour := map[series]map[int64]float64{}
	add := func(s slot, scope string) {
		key := series{s.provider, s.account, scope}
		if byHour[key] == nil {
			byHour[key] = map[int64]float64{}
		}
		byHour[key][s.hour] += float64(s.cents) / 100
	}
	for _, s := range found {
		if own[s] {
			continue
		}
		add(s, "")
		scoped := false
		for _, scope := range scopes {
			if matches(s.model, scope) {
				scoped = true
				add(s, scope)
			}
		}
		if scoped {
			add(s, "*")
		}
	}
	out := map[series]timeline{}
	for key, hours := range byHour {
		out[key] = newTimeline(hours)
	}
	return out, nil
}

// addPeers adds the peers' spend inside each reading's window to the reading.
func addPeers(db *DB, points []Point) error {
	var scopes []string
	for i := range points {
		if scope := Scope(points[i].Window); scope != "" && !slices.Contains(scopes, scope) {
			scopes = append(scopes, scope)
		}
	}
	spend, err := peerSpend(db, scopes)
	if err != nil || len(spend) == 0 {
		return err
	}
	resets := map[string]float64{} // the same few repeat
	for i := range points {
		p := &points[i]
		if _, ok := spend[series{p.Provider, p.Account, ""}]; !ok {
			continue
		}
		observed, _, ok := py.FromISO(p.Observed)
		if !ok {
			continue
		}
		start := 0.0
		if p.HasResets {
			end, known := resets[p.Resets]
			if !known {
				if at, _, ok := py.FromISO(p.Resets); ok {
					end = float64(at.Unix())
				}
				resets[p.Resets] = end
			}
			if start = end - 7*86400; p.Window == "five_hour" {
				start = end - 5*3600
			}
		}
		now := float64(observed.UnixMilli()) / 1000
		inside := func(scope string) float64 {
			t, ok := spend[series{p.Provider, p.Account, scope}]
			if !ok || now <= start {
				return 0
			}
			return t.at(now) - t.at(start)
		}
		p.Cost += inside(Scope(p.Window))
		if Scope(p.Window) == "" {
			p.scoped += inside("*")
		}
	}
	return nil
}
