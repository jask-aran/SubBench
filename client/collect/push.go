package collect

import (
	"bytes"
	"compress/gzip"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/jask-aran/SubBench/client/estimate"
	"github.com/jask-aran/SubBench/client/py"
	"github.com/jask-aran/SubBench/client/store"
)

const (
	schemaVersion = 1
	maxRows       = 5000 // of quota readings, and of usage, in one batch
)

// Pseudonym is a one-way, stable stand-in for a provider's account id. The ids are random,
// so a hash cannot be guessed back, and one account hashes alike on every machine, which is
// what lets two collectors on it pool their readings.
func Pseudonym(account string) string {
	sum := sha256.Sum256([]byte("subbench:v1:" + account))
	return "acct-" + hex.EncodeToString(sum[:])[:16]
}

// Pseudonymise replaces every account id in a payload, at any depth.
func Pseudonymise(value any) any {
	switch v := value.(type) {
	case *py.Dict:
		out := &py.Dict{Keys: v.Keys, Vals: make([]any, len(v.Vals))}
		for i, item := range v.Vals {
			if v.Keys[i] == "account_id" {
				if p, ok := item.(*string); ok && p != nil {
					item = *p
				}
				if id, ok := item.(string); ok && id != "" && !strings.HasPrefix(id, "acct-") {
					out.Vals[i] = Pseudonym(id)
					continue
				}
			}
			out.Vals[i] = Pseudonymise(item)
		}
		return out
	case []any:
		out := make([]any, len(v))
		for i := range v {
			out[i] = Pseudonymise(v[i])
		}
		return out
	}
	return value
}

// PushState is what one endpoint has acknowledged.
type PushState struct {
	Agent         string
	Readings, Use *string
}

func pushState(db *store.DB, endpoint string) (s PushState, err error) {
	err = db.QueryRow("SELECT agent_id, entitlement_cursor, usage_cursor FROM push_state WHERE endpoint = ?", endpoint).
		Scan(&s.Agent, &s.Readings, &s.Use)
	if err == sql.ErrNoRows {
		// Random, so it says nothing beyond "these came from one collector".
		id := make([]byte, 16)
		_, _ = rand.Read(id)
		id[6], id[8] = id[6]&0x0f|0x40, id[8]&0x3f|0x80
		s.Agent = fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:])
		_, err = db.Exec("INSERT INTO push_state (endpoint, agent_id) VALUES (?, ?)", endpoint, s.Agent)
	}
	return s, err
}

func query(db *store.DB, text string, args ...any) ([]any, error) {
	rows, err := db.Query(text, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	names, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	out := []any{}
	for rows.Next() {
		values, targets := make([]any, len(names)), make([]any, len(names))
		for i := range values {
			targets[i] = &values[i]
		}
		if err := rows.Scan(targets...); err != nil {
			return nil, err
		}
		out = append(out, &py.Dict{Keys: names, Vals: values})
	}
	return out, rows.Err()
}

func pendingReadings(db *store.DB, cursor *string) ([]any, error) {
	return query(db, `SELECT observed_at, provider, account_id, window, used_percent, resets_at, duration_minutes, source, plan
		FROM entitlement_snapshots WHERE ? IS NULL OR observed_at > ? ORDER BY observed_at LIMIT ?`, cursor, cursor, maxRows)
}

// pendingUsage is the usage of whole imports: a batch that ended inside one would move the
// cursor past rows it never sent.
func pendingUsage(db *store.DB, cursor *string) ([]any, error) {
	if os.Getenv("SUBBENCH_PUSH_RAW_USAGE") != "1" {
		return []any{}, nil
	}
	imports, err := query(db, `SELECT i.id, COUNT(u.id) AS n, COALESCE(i.last_seen_at, i.imported_at) AS seen
		FROM imports i JOIN usage_rows u ON u.import_id = i.id
		WHERE ? IS NULL OR COALESCE(i.last_seen_at, i.imported_at) > ? GROUP BY i.id ORDER BY seen, i.id`, cursor, cursor)
	if err != nil {
		return nil, err
	}
	var ids []string
	total := int64(0)
	for _, row := range imports {
		n := row.(*py.Dict).Get("n").(int64)
		if len(ids) > 0 && total+n > maxRows {
			break
		}
		ids, total = append(ids, fmt.Sprint(row.(*py.Dict).Get("id"))), total+n
	}
	if len(ids) == 0 {
		return []any{}, nil
	}
	return query(db, `SELECT CAST(u.import_id AS TEXT) AS import_key, i.imported_at,
		COALESCE(i.last_seen_at, i.imported_at) AS last_seen_at, i.account_id, u.provider, u.period_start, u.model,
		u.input_tokens, u.cached_input_tokens, u.cache_write_tokens, u.cache_read_tokens, u.output_tokens,
		u.reasoning_output_tokens, u.reported_cost_usd, u.source_path
		FROM usage_rows u JOIN imports i ON i.id = u.import_id
		WHERE u.import_id IN (`+strings.Join(ids, ",")+`) ORDER BY u.import_id, u.id`)
}

func gzipText(value any) string {
	var out bytes.Buffer
	writer, _ := gzip.NewWriterLevel(&out, 6)
	_, _ = writer.Write(py.Dumps(value, py.Style{Compact: true}))
	_ = writer.Close()
	return base64.StdEncoding.EncodeToString(out.Bytes())
}

// Payload is one push. It is the only place one is assembled, so the only place ids are
// hashed: nothing leaves with a provider's own account id. With packed, each report travels
// as gzip, which the server stores and serves without opening.
func Payload(agent string, readings, use []any, reports *py.Dict, packed bool) *py.Dict {
	payload := py.D("agent_id", agent, "schema_version", schemaVersion, "entitlements", readings, "usage", use)
	hashed := Pseudonymise(payload).(*py.Dict)
	reports = Pseudonymise(reports).(*py.Dict)
	if !packed {
		return hashed.With("reports", reports)
	}
	stamp := store.Stamp()
	texts := &py.Dict{}
	for i, kind := range reports.Keys {
		texts.Set(kind, gzipText(reports.Vals[i].(*py.Dict).With("generated_at", stamp)))
	}
	texts.Set("pool_input", gzipText(estimate.PoolInput(reports.Get("history").(*py.Dict))))
	page := py.Dumps(sitePart(reports), py.Style{Compact: true})
	return hashed.With("report_gz", texts).With("report_text", py.D("site", string(page)))
}

func keep(row *py.Dict, names ...string) *py.Dict {
	out := &py.Dict{}
	for _, name := range names {
		out.Set(name, row.Get(name))
	}
	return out
}

// sitePart is what the site's pages read of a report, about a tenth of it.
func sitePart(reports *py.Dict) *py.Dict {
	history := reports.Get("history").(*py.Dict)
	windows, models := []any{}, []any{}
	for _, item := range history.Get("windows").([]any) {
		row := item.(*py.Dict)
		reset, _ := row.Get("reset_key").(string)
		if !strings.Contains(reset, "~via~") && (row.Get("tier") == "confirmed" || row.Get("window") != "five_hour") {
			windows = append(windows, keep(row, "provider", "product", "window", "reset_key", "tier", "estimate_usd", "coverage_percent"))
		}
	}
	oldest := store.Now().UTC().AddDate(0, 0, -7*26).Format("2006-01-02")
	for _, item := range reports.Get("models").(*py.Dict).Get("models").([]any) {
		row := item.(*py.Dict)
		if reset := row.Get("resets_at"); reset != nil && reparse(row).Get("resets_at").Text() >= oldest {
			models = append(models, keep(row, "provider", "window", "resets_at", "model", "total_tokens"))
		}
	}
	return keep(history, "products", "products_likely", "products_open", "product_series").With("windows", windows).With("models", models)
}

// PushResult is how a push went.
type PushResult struct {
	Readings, Usage int
	Drained         bool
	Message         string
}

func advance(db *store.DB, endpoint string, readings, use []any, failure any) error {
	last := func(rows []any, name string) any {
		if len(rows) == 0 {
			return nil
		}
		return rows[len(rows)-1].(*py.Dict).Get(name)
	}
	_, err := db.Exec(`UPDATE push_state SET entitlement_cursor = COALESCE(?, entitlement_cursor),
		usage_cursor = COALESCE(?, usage_cursor), last_pushed_at = ?, last_error = ? WHERE endpoint = ?`,
		last(readings, "observed_at"), last(use, "last_seen_at"), store.Stamp(), failure, endpoint)
	return err
}

// Push sends what the endpoint has not acknowledged. The cursor moves only on success, so a
// lost answer costs a repeat and never a gap. reports may be nil, to derive them if needed.
func Push(db *store.DB, endpoint, token string, reports *py.Dict) (PushResult, error) {
	total := PushResult{Drained: true, Message: "nothing to push"}
	for range 50 {
		state, err := pushState(db, endpoint)
		if err != nil {
			return total, err
		}
		readings, err := pendingReadings(db, state.Readings)
		if err != nil {
			return total, err
		}
		use, err := pendingUsage(db, state.Use)
		if err != nil {
			return total, err
		}
		if len(readings)+len(use) == 0 {
			total.Drained, total.Message = true, "nothing to push"
			return total, nil
		}
		if reports == nil {
			if reports, err = estimate.Reports(db); err != nil {
				return total, err
			}
		}
		_, err = request(call{url: endpoint, purpose: "push", method: "POST", credential: "push", timeout: 30 * time.Second,
			body:    py.Dumps(Payload(state.Agent, readings, use, reports, true), py.Style{}),
			headers: map[string]string{"Content-Type": "application/json", "Authorization": "Bearer " + token, "User-Agent": pushAgent}})
		if err != nil {
			detail := err.Error()
			var status *StatusError
			if errors.As(err, &status) {
				detail = fmt.Sprintf("HTTP %d: %s", status.Code, clip(status.Body, 200))
			}
			total.Drained, total.Message = false, "push failed: "+detail
			return total, advance(db, endpoint, nil, nil, detail)
		}
		if err := advance(db, endpoint, readings, use, nil); err != nil {
			return total, err
		}
		total.Readings += len(readings)
		total.Usage += len(use)
		total.Message = fmt.Sprintf("pushed %d entitlement, %d usage row(s)", len(readings), len(use))
		if total.Drained = len(readings) < maxRows && len(use) < maxRows; total.Drained {
			return total, nil
		}
	}
	total.Message += "; batch limit reached"
	return total, nil
}

// Preview is the payload the next push would send. It sends nothing.
func Preview(db *store.DB, endpoint string) (*py.Dict, error) {
	state := PushState{Agent: "(assigned on the first push)"}
	err := db.QueryRow("SELECT agent_id, entitlement_cursor, usage_cursor FROM push_state WHERE endpoint = ?", endpoint).
		Scan(&state.Agent, &state.Readings, &state.Use)
	if err != nil && err != sql.ErrNoRows {
		return nil, err
	}
	readings, err := pendingReadings(db, state.Readings)
	if err != nil {
		return nil, err
	}
	use, err := pendingUsage(db, state.Use)
	if err != nil {
		return nil, err
	}
	reports, err := estimate.Reports(db)
	if err != nil {
		return nil, err
	}
	return Payload(state.Agent, readings, use, reports, false), nil
}

func rowValue(row any, name string) any { return row.(*py.Dict).Get(name) }
