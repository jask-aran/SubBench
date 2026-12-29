package usage

import (
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/jask-aran/SubBench/client/py"
)

// Row is one priced usage row of an import (subbench/ccusage.py UsageRow). Start, End, Model
// and Cost are nil where the report has none.
type Row struct {
	Start, End, Model                             *string
	Input, Cached, Write, Read, Output, Reasoning int64
	Cost                                          *string
	Path                                          string
}

var (
	tokenNames = [6][]string{
		{"inputTokens", "input_tokens"},
		{"cachedInputTokens", "cached_input_tokens"},
		{"cacheCreationTokens", "cache_creation_input_tokens", "cacheWriteTokens", "cache_write_tokens"},
		{"cacheReadTokens", "cache_read_input_tokens", "cache_read_tokens"},
		{"outputTokens", "output_tokens"},
		{"reasoningOutputTokens", "reasoning_output_tokens", "thinkingTokens", "thinking_tokens"},
	}
	modelNames     = []string{"model", "modelName", "model_name"}
	costNames      = []string{"costUSD", "costUsd", "cost_usd", "totalCost", "total_cost"}
	startNames     = []string{"periodStart", "startTime", "start", "date", "period", "week", "month"}
	endNames       = []string{"periodEnd", "endTime", "end"}
	breakdownNames = []string{"modelBreakdowns", "model_breakdowns", "models"}
	containerNames = []string{"daily", "weekly", "monthly", "sessions", "blocks", "data", "items", "results"}
)

// layered reads a breakdown over the row it belongs to, as {**row, **breakdown} does.
type layered []py.Value

func (l layered) get(name string) py.Value {
	for _, v := range l {
		if found := v.Get(name); found.Kind != py.Absent {
			return found
		}
	}
	return py.Value{}
}

func hasTokens(v py.Value) bool {
	for _, names := range tokenNames {
		for _, name := range names {
			if v.Get(name).Kind != py.Absent {
				return true
			}
		}
	}
	return false
}

// Normalise finds the token-bearing rows of a ccusage-shaped report.
func Normalise(payload py.Value, provider string) ([]Row, error) {
	var rows []Row
	seen := map[string]bool{}
	var failure error
	keep := func(row *Row, err error) {
		if err != nil && failure == nil {
			failure = err
		}
		if row == nil {
			return
		}
		key := fmt.Sprintf("%q %q %q %d %d %d %d %d %d %q %q", text(row.Start), text(row.End), text(row.Model), row.Input,
			row.Cached, row.Write, row.Read, row.Output, row.Reasoning, text(row.Cost), row.Path)
		if !seen[key] {
			seen[key] = true
			rows = append(rows, *row)
		}
	}
	candidates(payload, "$", func(path string, candidate py.Value) {
		breakdowns, models := breakdownsOf(candidate)
		if len(breakdowns) == 0 {
			keep(normaliseRow(layered{candidate}, provider, path, nil, candidate))
			return
		}
		aggregate := decimalText(candidate, costNames) != nil
		for i, breakdown := range breakdowns {
			var cost py.Value
			if !aggregate {
				cost = breakdown
			}
			keep(normaliseRow(layered{breakdown, candidate}, provider, fmt.Sprintf("%s.modelBreakdowns[%d]", path, i), models[i], cost))
		}
		if aggregate {
			none := ""
			keep(normaliseRow(layered{candidate}, provider, path, &none, candidate))
		}
	})
	if failure != nil {
		return nil, failure
	}
	if len(rows) == 0 {
		return nil, errors.New("No token-bearing rows found. Save the payload and report the ccusage version so an adapter can be added.")
	}
	return rows, nil
}

func text(s *string) string {
	if s == nil {
		return "\x00"
	}
	return *s
}

func candidates(v py.Value, path string, visit func(string, py.Value)) {
	if v.Kind == py.List {
		for i, item := range v.Items {
			candidates(item, fmt.Sprintf("%s[%d]", path, i), visit)
		}
		return
	}
	if v.Kind != py.Object {
		return
	}
	if hasTokens(v) {
		visit(path, v)
		return
	}
	preferred := false
	for _, name := range containerNames {
		if child := v.Get(name); child.Kind == py.List || child.Kind == py.Object {
			preferred = true
			candidates(child, path+"."+name, visit)
		}
	}
	if preferred {
		return
	}
	for i, name := range v.Names() {
		if child := v.Items[i]; child.Kind == py.List || child.Kind == py.Object {
			candidates(child, path+"."+name, visit)
		}
	}
}

// breakdownsOf is a row's per-model rows, and the model each is filed under when the
// report keys them by name instead.
func breakdownsOf(v py.Value) ([]py.Value, []*string) {
	for _, name := range breakdownNames {
		candidate := v.Get(name)
		if candidate.Kind == py.List && len(candidate.Items) > 0 && slices.ContainsFunc(candidate.Items, hasTokens) &&
			!slices.ContainsFunc(candidate.Items, func(item py.Value) bool { return item.Kind != py.Object }) {
			return candidate.Items, make([]*string, len(candidate.Items))
		}
		if candidate.Kind == py.Object {
			var items []py.Value
			var models []*string
			for i, model := range candidate.Names() {
				item := candidate.Items[i]
				if item.Kind != py.Object || !hasTokens(item) {
					continue
				}
				named := &model
				if item.Get("model").Kind != py.Absent {
					named = nil
				}
				items, models = append(items, item), append(models, named)
			}
			if len(items) > 0 {
				return items, models
			}
		}
	}
	return nil, nil
}

// normaliseRow reads one row. model overrides the row's own "model" key; "" removes it.
func normaliseRow(v layered, provider, path string, model *string, cost py.Value) (*Row, error) {
	var counts [6]int64
	total := int64(0)
	for i, names := range tokenNames {
		for _, name := range names {
			raw := v.get(name)
			if raw.None() || raw.Kind == py.Bool {
				continue
			}
			var n int64
			var ok bool
			switch raw.Kind {
			case py.Int:
				n, ok = raw.Integer()
			case py.Float:
				n, ok = int64(raw.Num()), true
			case py.Str:
				parsed, err := strconv.ParseInt(strings.TrimSpace(raw.Text()), 10, 64)
				n, ok = parsed, err == nil
			}
			if !ok {
				continue
			}
			if n < 0 {
				return nil, fmt.Errorf("negative token count in field %s", name)
			}
			counts[i] = n
			break
		}
		total |= counts[i]
	}
	if total == 0 {
		return nil, nil
	}
	if provider == "codex" && counts[1] > counts[0] {
		return nil, fmt.Errorf("cached input exceeds total input at %s; refusing to create an invalid valuation row", path)
	}
	row := &Row{Input: counts[0], Cached: counts[1], Write: counts[2], Read: counts[3], Output: counts[4], Reasoning: counts[5],
		Start: firstText(v, startNames), End: firstText(v, endNames), Cost: decimalText(cost, costNames), Path: path}
	switch {
	case model != nil && *model != "":
		row.Model = model
	case model != nil:
		row.Model = firstText(v, modelNames[1:])
	default:
		row.Model = firstText(v, modelNames)
	}
	return row, nil
}

func firstText(v layered, names []string) *string {
	for _, name := range names {
		if raw := v.get(name); !raw.None() {
			if s := raw.String(); strings.TrimSpace(s) != "" {
				return &s
			}
		}
	}
	return nil
}

var decimal = regexp.MustCompile(`^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$`)

// decimalText is str(Decimal(str(value))) of the first name that holds a number.
func decimalText(v py.Value, names []string) *string {
	for _, name := range names {
		raw := v.Get(name)
		if raw.None() || raw.Kind == py.Bool {
			continue
		}
		m := decimal.FindStringSubmatch(strings.TrimSpace(raw.String()))
		if m == nil || m[2]+m[3] == "" {
			continue
		}
		exponent := 0
		if m[4] != "" {
			exponent, _ = strconv.Atoi(m[4])
		}
		digits := strings.TrimLeft(m[2]+m[3], "0")
		if digits == "" {
			digits = "0"
		}
		exponent -= len(m[3])
		point := len(digits) + exponent // where the decimal point falls in digits
		sign := strings.TrimPrefix(m[1], "+")
		var s string
		switch {
		case exponent == 0:
			s = digits
		case exponent < 0 && point > 0:
			s = digits[:point] + "." + digits[point:]
		case exponent < 0 && point > -6:
			s = "0." + strings.Repeat("0", -point) + digits
		default:
			s = digits[:1]
			if len(digits) > 1 {
				s += "." + digits[1:]
			}
			s += fmt.Sprintf("E%+d", point-1)
		}
		s = sign + s
		return &s
	}
	return nil
}

var dailyClasses = []string{"inputTokens", "outputTokens", "cacheCreationTokens", "cacheReadTokens"}

func dailyTokens(payload py.Value) (map[string][4]int64, error) {
	daily := payload.Get("daily")
	if daily.Kind != py.List {
		return nil, errors.New("expected a daily report")
	}
	days := map[string][4]int64{}
	for _, day := range daily.Items {
		if !day.Get("date").IsStr() {
			return nil, errors.New("expected a date for each day")
		}
		date := day.Get("date").Text()
		if _, ok := days[date]; ok {
			return nil, fmt.Errorf("duplicate day: %s", date)
		}
		var counts [4]int64
		for i, name := range dailyClasses {
			n, ok := countOr0(day.Get(name))
			if !ok {
				return nil, fmt.Errorf("invalid token count in field %s", name)
			}
			counts[i] = n
		}
		days[date] = counts
	}
	return days, nil
}

// CompareDaily is the number of days in either report, and those whose tokens differ.
func CompareDaily(left, right py.Value) (int, []string, error) {
	a, err := dailyTokens(left)
	if err != nil {
		return 0, nil, err
	}
	b, err := dailyTokens(right)
	if err != nil {
		return 0, nil, err
	}
	all := map[string]bool{}
	for date := range a {
		all[date] = true
	}
	for date := range b {
		all[date] = true
	}
	differing := []string{}
	for _, date := range sorted(all) {
		x, inA := a[date]
		if y, inB := b[date]; x != y || inA != inB {
			differing = append(differing, date)
		}
	}
	return len(all), differing, nil
}
