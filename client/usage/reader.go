package usage

import (
	"database/sql"
	"fmt"
	"os"
	"slices"
	"strings"

	"github.com/jask-aran/SubBench/client/py"
)

// Reader keeps what it has read, so each pass parses only what the agents appended. Its
// exported fields are what the reader cache stores between passes.
type Reader struct {
	Provider string
	Prices   *Prices
	Claude   map[string]*ClaudeFile
	Codex    map[string]*CodexFile
	Bursts   map[string]Burst
	OpenCode OpenCode
}

func NewReader(provider string, prices *Prices) *Reader {
	return &Reader{Provider: provider, Prices: prices, Claude: map[string]*ClaudeFile{},
		Codex: map[string]*CodexFile{}, Bursts: map[string]Burst{}}
}

// Hour is one model's usage in one UTC hour.
type Hour struct {
	Hour, Model                                     string
	Input, Write, Read, Output, Reasoning, Requests int64
	Cost                                            float64
}

// Result is one pass over a provider's logs.
type Result struct {
	Report *py.Dict // ccusage's `daily --json`
	Hours  []Hour
	Days   int
	Shared []Event // OpenCode's part of Codex usage
}

func (r *Reader) Read() Result {
	if r.Provider == "claude" {
		return r.claudeResult(r.claudeEntries())
	}
	events := slices.Clone(r.codexEvents())
	shared := r.OpenCode.read(ActiveAccount("codex"))
	result := r.codexResult(append(events, shared...))
	result.Shared = shared
	return result
}

type classes struct {
	input, output, write, read int64
	reasoning                  int64
	cost                       float64
}

func (c *classes) add(e *Entry) {
	c.input += e.Tokens.Input
	c.output += e.Tokens.Output
	c.write += e.Tokens.Write5m + e.Tokens.Write1h
	c.read += e.Tokens.Read
	c.cost += e.Cost
}

func (r *Reader) claudeResult(entries []*Entry) Result {
	type day struct {
		classes
		models map[string]*classes
	}
	days, hours := map[string]*day{}, map[[2]string]*Hour{}
	var out Result
	var order []*Hour
	var dates calendar
	for _, e := range entries {
		date, hour := dates.at(e.Millis)
		d := days[date]
		if d == nil {
			d = &day{models: map[string]*classes{}}
			days[date] = d
		}
		d.add(e)
		model := e.Model
		if model == "" { // counted in the day, in no model's breakdown
			model = "<synthetic>"
		} else {
			if d.models[model] == nil {
				d.models[model] = &classes{}
			}
			d.models[model].add(e)
		}
		h := hours[[2]string{hour, model}]
		if h == nil {
			h = &Hour{Hour: hour, Model: model}
			hours[[2]string{hour, model}] = h
			order = append(order, h)
		}
		h.Input += e.Tokens.Input
		h.Write += e.Tokens.Write5m + e.Tokens.Write1h
		h.Read += e.Tokens.Read
		h.Output += e.Tokens.Output
		h.Requests++
		h.Cost += e.Cost
	}
	for _, h := range order {
		h.Cost = py.Round(h.Cost, 10)
		out.Hours = append(out.Hours, *h)
	}
	var all classes
	var tokens int64
	rows := []any{}
	for _, date := range sorted(days) {
		d := days[date]
		names := sorted(d.models)
		breakdowns := []any{}
		for _, name := range names {
			m := d.models[name]
			breakdowns = append(breakdowns, py.D("modelName", name, "inputTokens", m.input, "outputTokens", m.output,
				"cacheCreationTokens", m.write, "cacheReadTokens", m.read, "reasoningOutputTokens", m.reasoning,
				"cost", py.Round(m.cost, 10)))
		}
		sum, cost := d.input+d.output+d.write+d.read, py.Round(d.cost, 10)
		rows = append(rows, py.D("date", date, "inputTokens", d.input, "outputTokens", d.output,
			"cacheCreationTokens", d.write, "cacheReadTokens", d.read, "totalTokens", sum, "totalCost", cost,
			"modelsUsed", names, "modelBreakdowns", breakdowns))
		all.input += d.input
		all.output += d.output
		all.write += d.write
		all.read += d.read
		all.cost += cost
		tokens += sum
	}
	out.Days = len(rows)
	out.Report = py.D("daily", rows, "totals", py.D("inputTokens", all.input, "outputTokens", all.output,
		"cacheCreationTokens", all.write, "cacheReadTokens", all.read, "totalCost", py.Round(all.cost, 10),
		"totalTokens", tokens), "source", "subbench claude logs")
	return out
}

func sorted[V any](m map[string]V) []string {
	names := make([]string, 0, len(m))
	for name := range m {
		names = append(names, name)
	}
	slices.Sort(names)
	return names
}

func (r *Reader) codexResult(events []Event) Result {
	days, hours := cells{index: map[[2]string]*cell{}}, cells{index: map[[2]string]*cell{}}
	var dates calendar
	for i := range events {
		e := &events[i]
		split := int64(defaultLongContext)
		if rate := r.Prices.Rate(e.Model); rate != nil {
			split = rate.SplitThreshold
		}
		long := e.Usage[0] > split
		day, hour := dates.at(e.Millis)
		days.add(day, e, long)
		hours.add(hour, e, long)
	}
	tier := configTier()
	var out Result
	for _, c := range hours.order {
		t := c.tokens.total
		out.Hours = append(out.Hours, Hour{Hour: c.when, Model: c.model, Input: max(0, t.input-(t.cached+t.creation)),
			Write: t.creation, Read: t.cached, Output: t.output, Reasoning: c.reasoning, Requests: c.requests,
			Cost: py.Round(c.cost(r.Prices, tier), 10)})
	}
	slices.SortFunc(days.order, func(a, b *cell) int {
		if a.when != b.when {
			return strings.Compare(a.when, b.when)
		}
		return strings.Compare(a.model, b.model)
	})
	fields := []string{"inputTokens", "outputTokens", "cacheCreationTokens", "cacheReadTokens", "reasoningOutputTokens", "totalTokens"}
	var totals [6]int64
	var totalCost float64
	rows := []any{}
	for from := 0; from < len(days.order); {
		to := from
		var sums [6]int64
		var costs []float64
		var names []string
		models := []any{}
		for ; to < len(days.order) && days.order[to].when == days.order[from].when; to++ {
			c := days.order[to]
			t := c.tokens.total
			values := [6]int64{max(0, t.input-(t.cached+t.creation)), t.output, t.creation, t.cached, c.reasoning, c.total}
			cost := py.Round(c.cost(r.Prices, tier), 10)
			row := py.D("modelName", c.model)
			for i, name := range fields {
				row.Set(name, values[i])
				sums[i] += values[i]
			}
			row.Set("cost", cost)
			row.Set("isFallback", c.fallback)
			models, names, costs = append(models, row), append(names, c.model), append(costs, cost)
		}
		row := py.D("date", days.order[from].when)
		for i, name := range fields {
			row.Set(name, sums[i])
			totals[i] += sums[i]
		}
		cost := py.Round(py.Sum(costs), 10)
		totalCost += cost
		row.Set("totalCost", cost)
		row.Set("modelsUsed", names)
		row.Set("modelBreakdowns", models)
		rows = append(rows, row)
		from = to
	}
	summary := &py.Dict{}
	for i, name := range fields {
		summary.Set(name, totals[i])
	}
	summary.Set("totalCost", py.Round(totalCost, 10))
	out.Days = len(rows)
	out.Report = py.D("daily", rows, "totals", summary, "source", "subbench codex logs")
	return out
}

// ---------------------------------------------------------------- OpenCode

// OpenCode holds the OpenAI usage read from OpenCode's database, until that changes.
type OpenCode struct {
	Stamp  string
	Events []Event
}

func (o *OpenCode) read(account string) []Event {
	stamp := account
	for _, path := range []string{openCodeDB(), openCodeDB() + "-wal"} {
		if info, err := os.Stat(path); err == nil {
			stamp += fmt.Sprintf("|%d:%d:%d", inode(info), info.Size(), info.ModTime().UnixNano())
		}
	}
	if stamp == o.Stamp {
		return o.Events
	}
	o.Stamp, o.Events = stamp, nil
	if !isFile(openCodeDB()) {
		return nil
	}
	db, err := sql.Open("sqlite", "file:"+openCodeDB()+"?mode=ro&_pragma=busy_timeout(1000)")
	if err != nil {
		return nil
	}
	defer db.Close()
	allowed := openCodeCredentials(db, account)
	if len(allowed) == 0 {
		return nil
	}
	rows, err := db.Query(`SELECT id, json_extract(data, '$.model.id'), json_extract(data, '$.time.created'),
		json_extract(data, '$.time.completed'), time_created, json_extract(data, '$.tokens.input'),
		json_extract(data, '$.tokens.output'), json_extract(data, '$.tokens.reasoning'),
		json_extract(data, '$.tokens.cache.read'), json_extract(data, '$.tokens.cache.write')
		FROM session_message
		WHERE json_extract(data, '$.model.providerID') = 'openai'
		  AND json_extract(data, '$.credentialID') IN (?`+strings.Repeat(",?", len(allowed)-1)+`)
		  AND json_extract(data, '$.tokens') IS NOT NULL`, allowed...)
	if err != nil {
		return nil
	}
	defer rows.Close()
	type row struct {
		id string
		e  Event
	}
	var found []row
	for rows.Next() {
		var id, model, created, completed, inserted, input, output, reasoning, read, write any
		if rows.Scan(&id, &model, &created, &completed, &inserted, &input, &output, &reasoning, &read, &write) != nil {
			return nil
		}
		name, _ := model.(string)
		message, isText := id.(string)
		if name = strings.TrimSpace(name); name == "" || !isText {
			continue
		}
		in, out, think, hit, stored := whole(input), whole(output), whole(reasoning), whole(read), whole(write)
		if in|out|think|hit|stored == 0 {
			continue
		}
		var ms int64
		for _, at := range []any{completed, created, inserted} {
			if n, ok := at.(int64); ok && n > 0 {
				ms = n
				break
			}
		}
		if ms <= 0 {
			continue
		}
		// OpenCode reports reasoning beside the visible output and the cache beside the
		// uncached input. Codex, and its price, counts each inside the other.
		billedIn, billedOut := in+hit+stored, out+think
		found = append(found, row{message, Event{Millis: ms, Dated: true, Model: name,
			Usage: Usage{billedIn, hit, stored, billedOut, think, billedIn + billedOut}}})
	}
	if rows.Err() != nil {
		return nil
	}
	slices.SortStableFunc(found, func(a, b row) int {
		if a.e.Millis != b.e.Millis {
			return int(a.e.Millis - b.e.Millis)
		}
		return strings.Compare(a.id, b.id)
	})
	for _, f := range found {
		o.Events = append(o.Events, f.e)
	}
	return o.Events
}

func whole(v any) int64 {
	switch n := v.(type) {
	case int64:
		return max(0, n)
	case float64:
		if n == float64(int64(n)) {
			return max(0, int64(n))
		}
	}
	return 0
}

// openCodeCredentials is the OAuth credentials that spend the account's ChatGPT quota.
func openCodeCredentials(db *sql.DB, account string) []any {
	rows, err := db.Query("SELECT id, value FROM credential WHERE integration_id = 'openai'")
	if err != nil {
		return nil
	}
	defer rows.Close()
	var ids []any
	for rows.Next() {
		var id, raw sql.NullString
		if rows.Scan(&id, &raw) != nil || id.String == "" {
			continue
		}
		value, err := py.Parse([]byte(raw.String))
		if err != nil || value.Get("type").Text() != "oauth" {
			continue
		}
		owner := ""
		for _, name := range []string{"accountID", "accountId", "account_id"} {
			if v := value.Get("metadata").Get(name); v.Truthy() {
				owner = strings.TrimSpace(v.Text())
				break
			}
		}
		if owner != "" && (account == "" || owner == account) {
			ids = append(ids, id.String)
		}
	}
	return ids
}
