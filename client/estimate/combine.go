package estimate

import (
	"cmp"
	"fmt"
	"math"
	"slices"
	"strings"
	"time"

	"github.com/jask-aran/SubBench/client/py"
	"github.com/jask-aran/SubBench/client/store"
)

// account is one provider's account: the scope a ratio between two meters holds in.
type account struct{ Provider, Account string }

var windowMinutes = map[string]int{"five_hour": 300, "weekly": 10080}

// Ratio is how much of the weekly window one point of the five-hour window consumes.
type Ratio struct {
	account
	short, long           string
	shortQuota, longQuota float64
	ratio                 float64
}

func (r Ratio) dict() *py.Dict {
	return py.D("provider", r.Provider, "account_id", optional(r.Account), "short_window", r.short, "long_window", r.long,
		"short_quota_percent", r.shortQuota, "long_quota_percent", r.longQuota, "ratio", r.ratio)
}

// ratios measures each account's meters over the period both were observed.
func ratios(points []store.Point) []Ratio {
	var grouped ordered[account, map[string][]*store.Point]
	for i := range points {
		p := &points[i]
		if windowMinutes[p.Window] == 0 {
			grouped.at(account{p.Provider, p.Account})
			continue
		}
		windows := grouped.at(account{p.Provider, p.Account})
		if *windows == nil {
			*windows = map[string][]*store.Point{}
		}
		(*windows)[p.Window] = append((*windows)[p.Window], p)
	}
	var out []Ratio
	for i, owner := range grouped.keys {
		short, long := grouped.vals[i]["five_hour"], grouped.vals[i]["weekly"]
		if len(short) == 0 || len(long) == 0 {
			continue
		}
		byTime := func(a, b *store.Point) int { return strings.Compare(a.Observed, b.Observed) }
		slices.SortStableFunc(short, byTime)
		slices.SortStableFunc(long, byTime)
		start := max(short[0].Observed, long[0].Observed)
		end := min(short[len(short)-1].Observed, long[len(long)-1].Observed)
		if start >= end {
			continue
		}
		advance := func(rows []*store.Point) float64 {
			total := 0.0
			var last *store.Point
			for _, r := range rows {
				if r.Observed < start || r.Observed > end {
					continue
				}
				if last != nil && r.Used-last.Used > 0 {
					total += r.Used - last.Used
				}
				last = r
			}
			return total
		}
		s, l := advance(short), advance(long)
		if s < minRatioQuota || l < minRatioQuota {
			continue
		}
		out = append(out, Ratio{owner, "five_hour", "weekly", s, l, l / s})
	}
	return out
}

// converted restates short-window estimates as long-window ones.
func converted(estimates []*Estimate, all []Ratio) []*Estimate {
	var out []*Estimate
	for _, e := range estimates {
		i := slices.IndexFunc(all, func(r Ratio) bool {
			return r.Provider == e.Provider && r.Account == e.Account && r.short == e.Window
		})
		if i < 0 || e.USD <= 0 {
			continue
		}
		r := all[i]
		scale := 1 / r.ratio
		c := *e
		c.Window, c.Reset = r.long, e.Reset+"~via~"+e.Window
		c.USD, c.Lower, c.Upper = e.USD*scale, e.Lower*scale, e.Upper*scale
		c.QuotaSpan, c.MarginalSpan = e.QuotaSpan*r.ratio, e.MarginalSpan*r.ratio
		c.Covered, c.Unobserved = e.Covered*r.ratio, e.Unobserved*r.ratio
		c.Marginal, c.MarginalLower, c.MarginalUpper = scaled(e.Marginal, scale), nil, nil
		out = append(out, &c)
	}
	return out
}

func scaled(value *float64, scale float64) *float64 {
	if value == nil || *value == 0 {
		return nil
	}
	v := *value * scale
	return &v
}

func pooled(estimates []*Estimate) float64 {
	values, weights := make([]float64, len(estimates)), make([]float64, len(estimates))
	for i, e := range estimates {
		values[i] = e.USD
		if weights[i] = max(e.Covered, 0); weights[i] == 0 {
			weights[i] = e.QuotaSpan
		}
	}
	return WeightedQuantile(values, weights, 0.5)
}

const divergenceThreshold = 0.35

// divergences are independent measurements of one entitlement that no longer agree.
func divergences(estimates []*Estimate, all []Ratio, plans map[string]string) []any {
	found := []any{}
	add := func(provider, scope, subject string, expected, observed, difference float64, detail string) {
		found = append(found, py.D("provider", provider, "scope", scope, "subject", subject, "expected_usd", expected,
			"observed_usd", observed, "difference", difference, "detail", detail))
	}
	restated := converted(estimates, all)
	for _, r := range all {
		of := func(rows []*Estimate) []*Estimate {
			var out []*Estimate
			for _, e := range rows {
				if e.Provider == r.Provider && e.Account == r.Account && e.Window == r.long {
					out = append(out, e)
				}
			}
			return out
		}
		via, direct := of(restated), of(estimates)
		if len(via) == 0 || len(direct) == 0 {
			continue
		}
		expected, observed := pooled(via), pooled(direct)
		if expected <= 0 {
			continue
		}
		if difference := (observed - expected) / expected; math.Abs(difference) >= divergenceThreshold {
			add(r.Provider, "window", r.short+" vs "+r.long, expected, observed, difference,
				fmt.Sprintf("%s implies US$%s per %s entitlement, measured directly it is US$%s",
					r.short, py.Fixed(expected, 2), r.long, py.Fixed(observed, 2)))
		}
	}
	if len(plans) == 0 {
		return found
	}
	type product struct{ provider, plan, window string }
	var byPlan ordered[product, ordered[string, []*Estimate]]
	for _, e := range estimates {
		if plan := plans[e.Account]; plan != "" && e.Account != "" {
			rows := byPlan.at(product{e.Provider, plan, e.Window}).at(e.Account)
			*rows = append(*rows, e)
		}
	}
	for i, p := range byPlan.keys {
		accounts := byPlan.vals[i].vals
		if len(accounts) < 2 {
			continue
		}
		low, high := math.Inf(1), math.Inf(-1)
		for _, rows := range accounts {
			value := pooled(rows)
			low, high = min(low, value), max(high, value)
		}
		if low <= 0 {
			continue
		}
		if difference := (high - low) / low; difference >= divergenceThreshold {
			add(p.provider, "account", p.plan+" "+p.window, low, high, difference,
				fmt.Sprintf("two %s accounts measure the same %s entitlement at US$%s and US$%s",
					p.plan, p.window, py.Fixed(low, 2), py.Fixed(high, 2)))
		}
	}
	return found
}

// ---------------------------------------------------------------- confidence

const (
	confirmed   = "confirmed"
	likely      = "likely"
	provisional = "provisional"
)

type tier struct{ name, reason string }

func corroboration(e *Estimate, peers []*Estimate) (float64, *Estimate) {
	if e.QuotaSpan <= 0 || e.USD <= 0 || store.Scope(e.Window) != "" {
		return 0, nil
	}
	var best *Estimate
	closest := 0.0
	for _, p := range peers {
		if p.Window == e.Window || p.Provider != e.Provider || p.Account != e.Account || store.Scope(p.Window) != "" ||
			p.QuotaSpan <= 0 || p.USD <= 0 {
			continue
		}
		share := p.QuotaSpan / e.QuotaSpan
		if share <= 0 {
			continue
		}
		difference := math.Abs(p.USD/share-e.USD) / e.USD
		if best == nil || difference < closest {
			closest, best = difference, p
		}
	}
	return closest, best
}

func classify(e *Estimate, peers []*Estimate) tier {
	coverage := e.coverage()
	switch {
	case e.Covered < 25:
		return tier{provisional, fmt.Sprintf("only %s points of quota measured, need 25", py.Fixed(e.Covered, 0))}
	case coverage < 70:
		return tier{provisional, py.Fixed(100-coverage, 0) + "% of quota movement had no recorded spend beside it"}
	case e.Intervals < 12:
		return tier{provisional, fmt.Sprintf("%d independent readings, need 12", e.Intervals)}
	}
	note := ""
	if difference, peer := corroboration(e, peers); peer != nil && difference <= 0.15 {
		note = fmt.Sprintf("; meters agree with the %s window to %s", peer.Window, py.Percent(difference, 1))
	}
	if e.USD <= 0 || e.Upper <= 0 && e.Lower <= 0 {
		return tier{provisional, "not enough readings to bound the estimate" + note}
	}
	width := (e.Upper - e.Lower) / e.USD
	if width <= 0.5 {
		return tier{confirmed, "estimate is bounded to " + py.Percent(width, 0) + " of itself" + note}
	}
	return tier{likely, "estimate is bounded only to " + py.Percent(width, 0) + " of itself" + note}
}

// ---------------------------------------------------------------- rolling values

func evidence(e *Estimate) float64 {
	if e.Covered+e.Unobserved > 0 {
		return e.Covered
	}
	return e.QuotaSpan
}

type meter struct {
	account
	Window string
	pooled bool // every account of the provider together
}

// meters groups the informative windows per account and, where several accounts measure
// one limit, per provider.
func meters(estimates []*Estimate) (out ordered[meter, []*Estimate]) {
	var providers ordered[meter, []*Estimate]
	for _, e := range estimates {
		if evidence(e) < 5 || e.USD <= 0 || e.Reset == "unknown" {
			continue
		}
		own := out.at(meter{account{e.Provider, e.Account}, e.Window, false})
		*own = append(*own, e)
		all := providers.at(meter{account{e.Provider, ""}, e.Window, true})
		*all = append(*all, e)
	}
	for i, key := range providers.keys {
		rows := providers.vals[i]
		if slices.ContainsFunc(rows, func(e *Estimate) bool { return e.Account != rows[0].Account }) {
			*out.at(key) = rows
		}
	}
	for i := range out.vals {
		slices.SortStableFunc(out.vals[i], func(a, b *Estimate) int { return strings.Compare(a.Reset, b.Reset) })
	}
	return out
}

func (m meter) scope() string {
	if m.pooled {
		return "plan"
	}
	return "account"
}

func rolling(estimates []*Estimate, groups ordered[meter, []*Estimate]) []any {
	order := make([]int, len(groups.keys))
	for i := range order {
		order[i] = i
	}
	slices.SortStableFunc(order, func(a, b int) int {
		x, y := groups.keys[a], groups.keys[b]
		return cmp.Or(strings.Compare(x.Provider, y.Provider), strings.Compare(x.scope(), y.scope()),
			strings.Compare(x.Account, y.Account), strings.Compare(x.Window, y.Window))
	})
	out := []any{}
	for _, i := range order {
		key, recent := groups.keys[i], groups.vals[i]
		limit := 30
		if strings.HasPrefix(key.Window, "weekly") {
			limit = 10
		}
		recent = recent[max(0, len(recent)-limit):]
		var values, weights, marginals, marginalWeights, measured, spans []float64
		for _, e := range recent {
			values, weights = append(values, e.USD), append(weights, min(evidence(e), 100))
			measured, spans = append(measured, evidence(e)), append(spans, e.QuotaSpan)
			if e.Marginal != nil {
				marginals, marginalWeights = append(marginals, *e.Marginal), append(marginalWeights, min(e.MarginalSpan, 100))
			}
		}
		var marginal *float64
		if len(marginals) > 0 {
			m := WeightedQuantile(marginals, marginalWeights, 0.5)
			marginal = &m
		}
		coverage := 0.0
		if span := py.Sum(spans); span > 0 {
			coverage = 100 * py.Sum(measured) / span
		}
		row := py.D("provider", key.Provider, "window", key.Window, "estimate_usd", WeightedQuantile(values, weights, 0.5),
			"lower_usd", WeightedQuantile(values, weights, 0.10), "upper_usd", WeightedQuantile(values, weights, 0.90),
			"window_count", len(recent), "quota_span_percent", py.Sum(weights), "first_reset", recent[0].Reset,
			"latest_reset", recent[len(recent)-1].Reset, "account_id", optional(key.Account), "account_scope", key.scope(),
			"marginal_usd", marginal, "coverage_percent", coverage)
		var best *Estimate
		for _, e := range estimates {
			if e.Provider == key.Provider && e.Window == key.Window && e.Account == key.Account && (best == nil || e.Covered > best.Covered) {
				best = e
			}
		}
		t := tier{provisional, "no window-level estimate"}
		if best != nil {
			t = classify(best, estimates)
		}
		out = append(out, row.With("tier", t.name, "reason", t.reason))
	}
	return out
}

func regimes(groups ordered[meter, []*Estimate]) []any {
	type change struct {
		first string
		row   *py.Dict
	}
	var changes []change
	for i, key := range groups.keys {
		rows := groups.vals[i]
		if len(rows) <= 3 {
			continue
		}
		baseline, recent := rows[:len(rows)-3], rows[len(rows)-3:]
		usd := func(rows []*Estimate) (values []float64) {
			for _, e := range rows {
				values = append(values, e.USD)
			}
			return values
		}
		var measured []float64
		for _, e := range baseline {
			measured = append(measured, evidence(e))
		}
		total := py.Sum(measured)
		was, is := py.Median(usd(baseline)), py.Median(usd(recent))
		if total < 150 || was <= 0 {
			continue
		}
		moved := is/was - 1
		if math.Abs(moved) < 0.20 ||
			slices.ContainsFunc(recent, func(e *Estimate) bool { return (e.USD > was) != (moved > 0) }) {
			continue
		}
		status := "developing"
		if total >= 200 {
			status = "likely"
		}
		changes = append(changes, change{recent[0].Reset, py.D("provider", key.Provider, "window", key.Window, "status", status,
			"first_observed_reset", recent[0].Reset, "baseline_usd", was, "recent_usd", is, "change_percent", moved*100,
			"baseline_windows", len(baseline), "recent_windows", 3, "account_id", optional(key.Account), "account_scope", key.scope())})
	}
	slices.SortStableFunc(changes, func(a, b change) int { return strings.Compare(b.first, a.first) })
	out := []any{}
	for _, c := range changes {
		out = append(out, c.row)
	}
	return out
}

// ---------------------------------------------------------------- the settled series

func settled(estimates []*Estimate, all []Ratio, target string, now time.Time) []any {
	type point struct {
		e   *Estimate
		row *py.Dict
	}
	var points []point
	for _, e := range estimates {
		if e.USD <= 0 || e.Covered < 10 {
			continue
		}
		scale := 1.0
		if e.Window != target {
			i := slices.IndexFunc(all, func(r Ratio) bool {
				return r.Provider == e.Provider && r.Account == e.Account && r.short == e.Window
			})
			if i < 0 || all[i].long != target {
				continue
			}
			scale = 1 / all[i].ratio
		}
		points = append(points, point{e, py.D("provider", e.Provider, "account_id", optional(e.Account), "window", target,
			"source_window", e.Window, "at", e.Latest, "estimate_usd", e.USD*scale, "lower_usd", e.Lower*scale,
			"upper_usd", e.Upper*scale, "marginal_usd", scaled(e.Marginal, scale), "covered_quota_percent", e.Covered,
			"coverage_percent", e.coverage(), "slope_count", e.Slopes, "scale", scale, "estimator_version", Version,
			"settled", closed(e.Reset, now), "resets_at", e.Reset)})
	}
	slices.SortStableFunc(points, func(a, b point) int {
		return cmp.Or(strings.Compare(a.e.Provider, b.e.Provider), strings.Compare(a.e.Account, b.e.Account),
			strings.Compare(a.e.Latest, b.e.Latest))
	})
	out := []any{}
	for _, p := range points {
		out = append(out, p.row)
	}
	return out
}

// ---------------------------------------------------------------- per-model weights

type observation struct {
	provider string
	quota    float64
	tokens   map[string]float64
}

func observations(estimates []*Estimate, mix []store.Mix) []observation {
	key := func(m *store.Mix) string {
		if m.Resets == nil {
			return "unknown"
		}
		return resetKey(*m.Resets)
	}
	var keys ordered[account, []string]
	for i := range mix {
		list := keys.at(ownerOf(&mix[i]))
		*list = append(*list, key(&mix[i]))
	}
	clusters := map[account]map[string]string{}
	for i, owner := range keys.keys {
		clusters[owner] = clusterResets(keys.vals[i])
	}
	type window struct {
		account
		name, reset string // limits of different lengths can reset together
	}
	tokens := map[window]map[string]float64{}
	for i := range mix {
		owner := ownerOf(&mix[i])
		w := window{owner, mix[i].Window, clusters[owner][key(&mix[i])]}
		if tokens[w] == nil {
			tokens[w] = map[string]float64{}
		}
		tokens[w][mix[i].Model] = max(tokens[w][mix[i].Model], float64(mix[i].Tokens))
	}
	var out []observation
	for _, e := range estimates {
		if counts := tokens[window{account{e.Provider, e.Account}, e.Window, e.Reset}]; len(counts) > 0 {
			out = append(out, observation{e.Provider, e.Covered, counts})
		}
	}
	return out
}

func ownerOf(m *store.Mix) account {
	a := account{Provider: m.Provider}
	if m.Account != nil {
		a.Account = *m.Account
	}
	return a
}

// solve fits how much quota each model uses per token, or says why it cannot.
func solve(all []observation, provider string) *py.Dict {
	var windows []observation
	seen := map[string]bool{}
	var models []string
	for _, o := range all {
		if o.provider != provider {
			continue
		}
		windows = append(windows, o)
		for model := range o.tokens {
			if !seen[model] {
				seen[model] = true
				models = append(models, model)
			}
		}
	}
	slices.Sort(models)
	fit := func(count int, residual float64, reason string, weights []float64) *py.Dict {
		rows := []any{}
		for i, w := range weights {
			rows = append(rows, py.D("model", models[i], "quota_percent_per_million_tokens", w*1e6))
		}
		return py.D("provider", provider, "window_count", count, "residual", residual, "sufficient", weights != nil,
			"reason", reason, "weights", rows)
	}
	if len(models) == 0 {
		return fit(0, 0, "no model token counts recorded", nil)
	}
	required := len(models) + 3
	if len(windows) < required {
		return fit(len(windows), 0, fmt.Sprintf("%d windows for %d models, need %d", len(windows), len(models), required), nil)
	}
	var rows [][]float64
	var targets []float64
	for _, o := range windows {
		row := make([]float64, len(models))
		for i, model := range models {
			row[i] = o.tokens[model]
		}
		if py.Sum(row) <= 0 || o.quota <= 0 {
			continue
		}
		rows, targets = append(rows, row), append(targets, o.quota)
	}
	if len(rows) < required {
		return fit(len(rows), 0, fmt.Sprintf("%d usable windows for %d models, need %d", len(rows), len(models), required), nil)
	}
	for i, model := range models {
		low, high := math.Inf(1), math.Inf(-1)
		for _, row := range rows {
			share := row[i] / py.Sum(row)
			low, high = min(low, share), max(high, share)
		}
		if high-low < 0.05 {
			return fit(len(rows), 0, model+" share varies by less than 5% across windows", nil)
		}
	}
	weights, residual := nnls(rows, targets, len(models))
	return fit(len(rows), residual, "fitted", weights)
}

func nnls(rows [][]float64, targets []float64, n int) ([]float64, float64) {
	weights := make([]float64, n)
	product := func(value func(row int) float64) float64 {
		var s py.Summer
		for i := range rows {
			s.Add(value(i))
		}
		return s.Total()
	}
	ata, atb := make([][]float64, n), make([]float64, n)
	any := false
	for i := range n {
		ata[i] = make([]float64, n)
		for j := range n {
			ata[i][j] = product(func(r int) float64 { return float64(rows[r][i] * rows[r][j]) })
		}
		atb[i] = product(func(r int) float64 { return float64(rows[r][i] * targets[r]) })
		any = any || ata[i][i] > 0
	}
	if !any {
		return weights, math.Inf(1)
	}
	// Each weight has its own step, and convergence is judged in quota percent.
	limit := 1e-10 * math.Sqrt(product(func(r int) float64 { return float64(targets[r] * targets[r]) }))
	dot := func(row []float64) float64 {
		var s py.Summer
		for j := range n {
			s.Add(float64(row[j] * weights[j]))
		}
		return s.Total()
	}
	for range 500 {
		moved := 0.0
		for i := range n {
			if ata[i][i] <= 0 {
				continue
			}
			gradient := dot(ata[i]) - atb[i]
			updated := max(0, weights[i]-float64(gradient/ata[i][i]))
			moved = max(moved, float64(math.Abs(updated-weights[i])*math.Sqrt(ata[i][i])))
			weights[i] = updated
		}
		if moved < limit {
			break
		}
	}
	residual := 0.0
	for r, row := range rows {
		off := dot(row) - targets[r]
		residual += float64(off * off)
	}
	return weights, math.Sqrt(residual)
}
