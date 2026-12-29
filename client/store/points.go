package store

import (
	"database/sql"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// MaxCostAge is how old, in minutes, the cost beside a quota reading may be.
const MaxCostAge = 30.0

// Point is one priced quota reading, with each scoped limit taken out of the windows that
// contain it (subbench/scopes.py).
type Point struct {
	Provider, Window string
	Account, Plan    string // "" for none
	Observed         string
	Resets           string
	HasResets        bool
	Used, Cost       float64
	Excluded         float64 // scoped spend whose quota could not be taken out
	scoped           float64
	allowance        sql.NullFloat64
}

const (
	scopedPrefix = "weekly_"
	Parent       = "weekly" // the window a scoped meter's usage also moves
)

// Scope is the model family a scoped window limits: "fable" for "weekly_fable", else "".
func Scope(window string) string {
	scope, ok := strings.CutPrefix(window, scopedPrefix)
	if !ok {
		return ""
	}
	return scope
}

var notSlug = regexp.MustCompile(`[^a-z0-9]+`)

// ScopeSlug is a scope as model ids spell it.
func ScopeSlug(name string) string {
	return strings.Trim(notSlug.ReplaceAllString(strings.ToLower(name), "_"), "_")
}

func (p *Point) separate(scoped []*Point) {
	own := p.scoped
	unmatched := own
	if p.Window == Parent {
		for _, s := range scoped {
			if !s.allowance.Valid {
				continue
			}
			p.Used -= float64(s.Used*s.allowance.Float64) / 100
			unmatched -= s.Cost
		}
	}
	p.Cost -= own
	p.Excluded = max(unmatched, 0)
}

// Points is every usable reading, priced. It prices what is new first.
func Points(db *DB) ([]Point, error) {
	if err := Refresh(db); err != nil {
		return nil, err
	}
	rows, err := db.Query(`SELECT p.provider, p.account_id, p.window, p.observed_at, p.used_percent, p.resets_at,
		p.plan, p.cost_usd, p.scoped_cost_usd, p.allowance_percent
		FROM priced_points p WHERE p.cost_age_minutes <= ?
		ORDER BY p.provider, p.account_id, p.window, p.resets_at, p.observed_at`, MaxCostAge)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var points []Point
	names := map[string]string{} // the few accounts, plans, windows and resets repeat endlessly
	name := func(raw sql.RawBytes) string {
		if s, ok := names[string(raw)]; ok {
			return s
		}
		s := string(raw)
		names[s] = s
		return s
	}
	var provider, account, window, observed, resets, plan sql.RawBytes
	for rows.Next() {
		var p Point
		if err := rows.Scan(&provider, &account, &window, &observed, &p.Used, &resets, &plan, &p.Cost, &p.scoped, &p.allowance); err != nil {
			return nil, err
		}
		p.Provider, p.Account, p.Window, p.Plan = name(provider), name(account), name(window), name(plan)
		p.Resets, p.HasResets = name(resets), resets != nil
		p.Observed = string(observed)
		points = append(points, p)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	type moment struct{ provider, account, observed string }
	scoped := map[moment][]*Point{}
	for i := range points {
		if p := &points[i]; Scope(p.Window) != "" {
			at := moment{p.Provider, p.Account, p.Observed}
			scoped[at] = append(scoped[at], p)
		}
	}
	for i := range points {
		if p := &points[i]; Scope(p.Window) == "" {
			p.separate(scoped[moment{p.Provider, p.Account, p.Observed}])
		}
	}
	return points, nil
}

const (
	importMark   = "priced_points.import_watermark"
	importIDMark = "priced_points.import_id_watermark"
	scopesKey    = "priced_points.scopes"
	scopedModels = `EXISTS (SELECT 1 FROM temp.subbench_scopes sc
		WHERE instr('-' || lower(u.model) || '-', '-' || replace(sc.scope, '_', '-') || '-') > 0)`
)

func loadScopes(tx *sql.Tx) (string, error) {
	rows, err := tx.Query("SELECT DISTINCT window FROM entitlement_snapshots WHERE substr(window, 1, 7) = 'weekly_'")
	if err != nil {
		return "", err
	}
	var scopes []string
	for rows.Next() {
		var window string
		if err := rows.Scan(&window); err != nil {
			rows.Close()
			return "", err
		}
		if scope := Scope(window); scope != "" {
			scopes = append(scopes, scope)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return "", err
	}
	slices.Sort(scopes)
	if err := run(tx, "CREATE TEMP TABLE IF NOT EXISTS subbench_scopes (scope TEXT PRIMARY KEY)", "DELETE FROM temp.subbench_scopes"); err != nil {
		return "", err
	}
	for _, scope := range scopes {
		if _, err := tx.Exec("INSERT INTO temp.subbench_scopes (scope) VALUES (?)", scope); err != nil {
			return "", err
		}
	}
	return strings.Join(scopes, ","), nil
}

func fillScopedCost(tx *sql.Tx, since string) error {
	if err := run(tx, "DROP TABLE IF EXISTS temp.unpriced_ids"); err != nil {
		return err
	}
	// SQLite takes no parameters in CREATE TABLE AS under every driver; the date is ours.
	if _, err := tx.Exec(`CREATE TEMP TABLE unpriced_ids AS
		SELECT e.id FROM entitlement_snapshots e WHERE e.observed_at >= ?
		 AND e.provider IN (SELECT DISTINCT provider FROM entitlement_snapshots WHERE substr(window, 1, 7) = 'weekly_')`, since); err != nil {
		return err
	}
	return run(tx,
		"DROP TABLE IF EXISTS temp.scoped_prices",
		"CREATE TEMP TABLE scoped_prices AS "+statement("price_unpriced")+`
		 SELECT p.provider, COALESCE(p.account_id, '') AS account_key, p.window, p.observed_at, p.scoped_cost_usd FROM priced p`,
		`UPDATE priced_points SET scoped_cost_usd = s.scoped_cost_usd FROM temp.scoped_prices s
		  WHERE priced_points.provider = s.provider AND priced_points.account_key = s.account_key
		    AND priced_points.window = s.window AND priced_points.observed_at = s.observed_at`,
		"DROP TABLE IF EXISTS temp.scoped_prices", "DROP TABLE IF EXISTS temp.unpriced_ids")
}

// Refresh prices the readings not priced yet, and prices again those whose import moved.
// subbench/store.py refresh_priced_points explains each step.
func Refresh(db *DB) error {
	return db.Tx(func(tx *sql.Tx) error {
		marks := map[string]string{}
		rows, err := tx.Query("SELECT key, value FROM meta")
		if err != nil {
			return err
		}
		for rows.Next() {
			var key, value string
			if err := rows.Scan(&key, &value); err != nil {
				rows.Close()
				return err
			}
			marks[key] = value
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		scopes, err := loadScopes(tx)
		if err != nil {
			return err
		}
		if marks[scopesKey] != scopes {
			var first sql.NullString
			if err := tx.QueryRow("SELECT MIN(DATE(u.period_start)) FROM usage_rows u WHERE u.model IS NOT NULL AND " + scopedModels).Scan(&first); err != nil {
				return err
			}
			if first.Valid {
				if err := fillScopedCost(tx, first.String); err != nil {
					return err
				}
			}
			if err := SetMeta(tx, scopesKey, scopes); err != nil {
				return err
			}
		}
		highest, _ := strconv.ParseInt(marks[importIDMark], 10, 64)
		if _, err := tx.Exec(`DELETE FROM priced_points WHERE rowid IN (
			SELECT p.rowid FROM imports i
			  JOIN priced_points p ON p.provider = i.provider AND p.account_key = COALESCE(i.account_id, '')
			 WHERE (COALESCE(i.last_seen_at, i.imported_at) > ? OR i.id > ?)
			   AND COALESCE(i.last_seen_at, i.imported_at) <= p.observed_at
			   AND COALESCE(i.last_seen_at, i.imported_at) > p.import_seen_at)`, marks[importMark], highest); err != nil {
			return err
		}
		if err := run(tx, "DROP TABLE IF EXISTS temp.unpriced_ids", statement("unpriced_ids")); err != nil {
			return err
		}
		var pending int
		if err := tx.QueryRow("SELECT COUNT(*) FROM unpriced_ids").Scan(&pending); err != nil {
			return err
		}
		if pending > 0 {
			if _, err := tx.Exec(statement("price_unpriced") + `
				INSERT OR REPLACE INTO priced_points (provider, account_key, window, observed_at, account_id, used_percent, resets_at,
				  duration_minutes, plan, cost_usd, cost_age_minutes, import_seen_at, scoped_cost_usd, allowance_percent)
				SELECT p.provider, COALESCE(p.account_id, ''), p.window, p.observed_at, p.account_id, p.used_percent, p.resets_at,
				       p.duration_minutes, p.plan, p.cost_usd, p.cost_age_minutes, p.import_seen_at, p.scoped_cost_usd, p.allowance_percent
				  FROM priced p WHERE p.import_seen_at IS NOT NULL`); err != nil {
				return err
			}
		}
		if err := run(tx, "DROP TABLE IF EXISTS temp.unpriced_ids"); err != nil {
			return err
		}
		var mark string
		if err := tx.QueryRow(`SELECT COALESCE(MAX(COALESCE(last_seen_at, imported_at)), ''), COALESCE(MAX(id), 0) FROM imports`).Scan(&mark, &highest); err != nil {
			return err
		}
		if err := SetMeta(tx, importMark, mark); err != nil {
			return err
		}
		return SetMeta(tx, importIDMark, strconv.FormatInt(highest, 10))
	})
}

// Mix is one model's tokens in one reset window.
type Mix struct {
	Provider, Window, Model string
	Account, Resets         *string
	Tokens                  int64
}

// ModelMix is every window's tokens by model, from its newest import.
func ModelMix(db *DB) ([]Mix, error) {
	rows, err := db.Query(statement("model_mix"))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Mix
	for rows.Next() {
		var m Mix
		if err := rows.Scan(&m.Provider, &m.Account, &m.Window, &m.Resets, &m.Model, &m.Tokens); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// AccountPlans is the plan each account's provider reported.
func AccountPlans(db *DB) (map[string]string, error) {
	rows, err := db.Query("SELECT account_id, plan FROM accounts WHERE plan IS NOT NULL")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	plans := map[string]string{}
	for rows.Next() {
		var account, plan string
		if err := rows.Scan(&account, &plan); err != nil {
			return nil, err
		}
		plans[account] = plan
	}
	return plans, rows.Err()
}

// Adjust records spend found after a reading was priced. Repeating it changes nothing.
func Adjust(db *DB, window, observed, account string, cost float64) (bool, error) {
	changed := false
	err := db.Tx(func(tx *sql.Tx) error {
		if max(cost, -cost) < 1e-12 {
			return nil
		}
		var old float64
		err := tx.QueryRow(`SELECT cost_usd FROM usage_adjustments
			WHERE provider = 'codex' AND account_key = ? AND window = ? AND observed_at = ?`, account, window, observed).Scan(&old)
		if err != nil && err != sql.ErrNoRows {
			return err
		}
		delta := cost - old
		if max(delta, -delta) < 1e-12 {
			return nil
		}
		changed = true
		if _, err := tx.Exec(`INSERT INTO usage_adjustments (provider, account_key, window, observed_at, cost_usd, reason, updated_at)
			VALUES ('codex', ?, ?, ?, ?, 'opencode-openai', ?)
			ON CONFLICT(provider, account_key, window, observed_at) DO UPDATE SET cost_usd = excluded.cost_usd,
			  reason = excluded.reason, updated_at = excluded.updated_at`, account, window, observed, cost, Stamp()); err != nil {
			return err
		}
		_, err = tx.Exec(`UPDATE priced_points SET cost_usd = cost_usd + ?
			WHERE provider = 'codex' AND account_key = ? AND window = ? AND observed_at = ?`, delta, account, window, observed)
		return err
	})
	return changed, err
}
