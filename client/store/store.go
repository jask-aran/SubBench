// Package store is the local database: the same file, schema and statements as the Python
// client (subbench/store.py). The statements in sql/ are written out by export_sql.py.
package store

import (
	"crypto/sha256"
	"database/sql"
	"embed"
	"encoding/hex"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/jask-aran/SubBench/client/py"
	"github.com/jask-aran/SubBench/client/usage"
)

//go:embed sql/*.sql
var files embed.FS

func statement(name string) string {
	data, err := files.ReadFile("sql/" + name + ".sql")
	if err != nil {
		panic(err)
	}
	return string(data)
}

// Now is the clock every stored and derived time comes from.
var Now = time.Now

// Stamp is datetime.now(timezone.utc).isoformat().
func Stamp() string { return py.ISO(Now().UTC()) }

// Handle is what both a connection and a transaction can do.
type Handle interface {
	Exec(query string, args ...any) (sql.Result, error)
	Query(query string, args ...any) (*sql.Rows, error)
	QueryRow(query string, args ...any) *sql.Row
}

type DB struct{ *sql.DB }

// Open opens the database, creating it or bringing its schema up to date.
func Open(path string) (*DB, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, err
	}
	// Another process can hold the write lock while it prices readings again.
	raw, err := sql.Open("sqlite", "file:"+strings.NewReplacer("?", "%3f", "#", "%23", "%", "%25").Replace(path)+
		"?_pragma=busy_timeout(60000)&_pragma=foreign_keys(1)")
	if err != nil {
		return nil, err
	}
	raw.SetMaxOpenConns(1) // temporary tables belong to one connection
	db := &DB{raw}
	if _, err := db.Exec(statement("schema")); err != nil {
		db.Close()
		return nil, err
	}
	if err := db.migrate(); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

// Tx runs work in a transaction, undone if it fails.
func (db *DB) Tx(work func(tx *sql.Tx) error) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	if err := work(tx); err != nil {
		_ = tx.Rollback()
		return err
	}
	return tx.Commit()
}

func run(h Handle, statements ...string) error {
	for _, s := range statements {
		if _, err := h.Exec(s); err != nil {
			return err
		}
	}
	return nil
}

func hasColumn(h Handle, table, column string) (bool, error) {
	var n int
	err := h.QueryRow("SELECT COUNT(*) FROM pragma_table_info(?) WHERE name = ?", table, column).Scan(&n)
	return n > 0, err
}

func (db *DB) migrate() error {
	for _, need := range [][2]string{{"imports", "account_id"}, {"imports", "last_seen_at"}, {"entitlement_snapshots", "account_id"}} {
		ok, err := hasColumn(db, need[0], need[1])
		if err != nil {
			return err
		}
		if !ok {
			return fmt.Errorf("this database is from before SubBench 0.3 (%s has no %s); open it once with the Python client", need[0], need[1])
		}
	}
	for _, add := range [][3]string{
		{"entitlement_snapshots", "plan", "TEXT"},
		{"entitlement_snapshots", "allowance_percent", "REAL"},
		{"priced_points", "scoped_cost_usd", "REAL NOT NULL DEFAULT 0"},
		{"priced_points", "allowance_percent", "REAL"},
		{"priced_points", "import_id", "INTEGER"},
	} {
		ok, err := hasColumn(db, add[0], add[1])
		if err != nil {
			return err
		}
		if !ok {
			if _, err := db.Exec("ALTER TABLE " + add[0] + " ADD COLUMN " + add[1] + " " + add[2]); err != nil {
				return err
			}
		}
	}
	return nil
}

func null(text string) any {
	if text == "" {
		return nil
	}
	return text
}

// ---------------------------------------------------------------- what a pass records

func UpsertAccount(db *DB, a usage.Account) error {
	now := Stamp()
	_, err := db.Exec(`INSERT INTO accounts (account_id, alias, email, plan, first_seen, last_seen)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(account_id) DO UPDATE SET
		  alias = COALESCE(excluded.alias, accounts.alias),
		  email = COALESCE(excluded.email, accounts.email),
		  plan = COALESCE(excluded.plan, accounts.plan),
		  last_seen = excluded.last_seen`, a.ID, null(a.Alias), null(a.Email), null(a.Plan), now, now)
	return err
}

// DroppedPeriods counts the days the account's last import had and rows do not.
func DroppedPeriods(db *DB, provider, account string, rows []usage.Row) (int, error) {
	var latest int64
	err := db.QueryRow(`SELECT id FROM imports WHERE provider = ? AND account_id IS ?
		ORDER BY imported_at DESC LIMIT 1`, provider, null(account)).Scan(&latest)
	if err == sql.ErrNoRows {
		return 0, nil
	} else if err != nil {
		return 0, err
	}
	incoming := map[string]bool{}
	for _, row := range rows {
		if row.Start != nil {
			incoming[*row.Start] = true
		}
	}
	found, err := db.Query("SELECT DISTINCT period_start FROM usage_rows WHERE import_id = ? AND period_start IS NOT NULL", latest)
	if err != nil {
		return 0, err
	}
	defer found.Close()
	dropped := 0
	for found.Next() {
		var start string
		if err := found.Scan(&start); err != nil {
			return 0, err
		}
		if !incoming[start] {
			dropped++
		}
	}
	return dropped, found.Err()
}

// SaveImport stores a report, or confirms the import that already holds it. raw is the text
// its digest is taken over.
func SaveImport(db *DB, raw []byte, payload any, rows []usage.Row, provider, report, command, account string) (id int64, count int, created bool, err error) {
	sum := sha256.Sum256(raw)
	digest := hex.EncodeToString(sum[:])
	err = db.QueryRow("SELECT id FROM imports WHERE payload_sha256 = ? AND account_id IS ?", digest, null(account)).Scan(&id)
	if err == nil {
		if err = db.QueryRow("SELECT COUNT(*) FROM usage_rows WHERE import_id = ?", id).Scan(&count); err == nil {
			_, err = db.Exec("UPDATE imports SET last_seen_at = ? WHERE id = ?", Stamp(), id)
		}
		return id, count, false, err
	} else if err != sql.ErrNoRows {
		return 0, 0, false, err
	}
	err = db.Tx(func(tx *sql.Tx) error {
		now := Stamp()
		result, err := tx.Exec(`INSERT INTO imports (imported_at, provider, report, account_id, command, payload_sha256,
			raw_json, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, now, provider, report, null(account), command, digest,
			string(py.Dumps(payload, py.Style{SortKeys: true, Unicode: true})), now)
		if err != nil {
			return err
		}
		if id, err = result.LastInsertId(); err != nil {
			return err
		}
		insert, err := tx.Prepare(`INSERT INTO usage_rows (import_id, provider, report, period_start, period_end, model,
			input_tokens, cached_input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, reasoning_output_tokens,
			reported_cost_usd, source_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
		if err != nil {
			return err
		}
		defer insert.Close()
		for _, r := range rows {
			if _, err := insert.Exec(id, provider, report, r.Start, r.End, r.Model, r.Input, r.Cached, r.Write, r.Read,
				r.Output, r.Reasoning, r.Cost, r.Path); err != nil {
				return err
			}
		}
		return nil
	})
	return id, len(rows), true, err
}

// Window is one quota meter reading.
type Window struct {
	Provider, Window string
	Used             float64
	Resets           string // "" when the provider gave none
	Minutes          *int64
	Source           string
	Account, Plan    string
	Allowance        *float64
	Observed         string // when it was read, if not now
}

// PlanMoves names a plan change on an account. Call it before the new readings are stored.
func PlanMoves(db *DB, rows []Window) ([]string, error) {
	var messages []string
	seen := map[[3]string]bool{}
	for _, row := range rows {
		key := [3]string{row.Provider, row.Account, row.Window}
		if row.Plan == "" || seen[key] {
			continue
		}
		seen[key] = true
		var previous string
		err := db.QueryRow(`SELECT plan FROM entitlement_snapshots
			WHERE provider = ? AND account_id IS ? AND window = ? AND plan IS NOT NULL
			ORDER BY observed_at DESC LIMIT 1`, row.Provider, null(row.Account), row.Window).Scan(&previous)
		if err != nil && err != sql.ErrNoRows {
			return nil, err
		}
		if err == nil && previous != "" && previous != row.Plan {
			messages = append(messages, fmt.Sprintf("plan changed %s -> %s (%s)", previous, row.Plan, row.Window))
		}
	}
	return messages, nil
}

func SaveEntitlements(db *DB, rows []Window, observed string) error {
	return db.Tx(func(tx *sql.Tx) error {
		for _, r := range rows {
			at := r.Observed
			if at == "" {
				at = observed
			}
			if _, err := tx.Exec(`INSERT OR IGNORE INTO entitlement_snapshots
				(observed_at, provider, account_id, window, used_percent, resets_at, duration_minutes, source, plan, allowance_percent)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, at, r.Provider, null(r.Account), r.Window, r.Used, null(r.Resets),
				r.Minutes, r.Source, null(r.Plan), r.Allowance); err != nil {
				return err
			}
		}
		return nil
	})
}

// SaveHourly writes the hours whose figures changed, so an hour keeps the account it was
// spent on after another becomes active.
func SaveHourly(db *DB, provider, account string, hours []usage.Hour) (int, error) {
	known := map[[2]string]usage.Hour{}
	rows, err := db.Query(`SELECT hour, model, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens,
		reasoning_output_tokens, requests, cost_usd FROM usage_hourly WHERE provider = ?`, provider)
	if err != nil {
		return 0, err
	}
	for rows.Next() {
		var h usage.Hour
		if err := rows.Scan(&h.Hour, &h.Model, &h.Input, &h.Write, &h.Read, &h.Output, &h.Reasoning, &h.Requests, &h.Cost); err != nil {
			rows.Close()
			return 0, err
		}
		known[[2]string{h.Hour, h.Model}] = h
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}
	changed := slices.DeleteFunc(slices.Clone(hours), func(h usage.Hour) bool {
		old, ok := known[[2]string{h.Hour, h.Model}]
		if ok && h.Requests < old.Requests {
			return true // its logs are being deleted: keep what was recorded
		}
		if !ok || math.Abs(old.Cost-h.Cost) > 1e-9 {
			return false
		}
		old.Cost = h.Cost
		return old == h
	})
	if len(changed) == 0 {
		return 0, nil
	}
	now := Stamp()
	return len(changed), db.Tx(func(tx *sql.Tx) error {
		for _, h := range changed {
			if _, err := tx.Exec(`INSERT INTO usage_hourly (provider, hour, model, account_id, input_tokens, cache_write_tokens,
				cache_read_tokens, output_tokens, reasoning_output_tokens, requests, cost_usd, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT (provider, hour, model) DO UPDATE SET account_id = excluded.account_id,
				  input_tokens = excluded.input_tokens, cache_write_tokens = excluded.cache_write_tokens,
				  cache_read_tokens = excluded.cache_read_tokens, output_tokens = excluded.output_tokens,
				  reasoning_output_tokens = excluded.reasoning_output_tokens, requests = excluded.requests,
				  cost_usd = excluded.cost_usd, updated_at = excluded.updated_at`,
				provider, h.Hour, h.Model, null(account), h.Input, h.Write, h.Read, h.Output, h.Reasoning, h.Requests, h.Cost, now); err != nil {
				return err
			}
		}
		return nil
	})
}

func SetMeta(h Handle, key, value string) error {
	_, err := h.Exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value)
	return err
}

func SaveReport(db *DB, kind string, payload []byte) error {
	_, err := db.Exec(`INSERT INTO reports (kind, generated_at, payload) VALUES (?, ?, ?)
		ON CONFLICT(kind) DO UPDATE SET generated_at = excluded.generated_at, payload = excluded.payload`, kind, Stamp(), string(payload))
	return err
}
