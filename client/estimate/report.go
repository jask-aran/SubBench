package estimate

import (
	"cmp"
	"slices"
	"strings"
	"time"

	"github.com/jask-aran/SubBench/client/py"
	"github.com/jask-aran/SubBench/client/store"
)

var providerNames = map[string]string{"codex": "ChatGPT", "claude": "Claude"}

func titled(s string) string { return py.Title(strings.ReplaceAll(s, "_", " ")) }

func productLabel(provider, plan string) string {
	name := providerNames[provider]
	if name == "" {
		name = titled(provider)
	}
	if base, scope, ok := strings.Cut(plan, "+"); ok {
		return productLabel(provider, base) + " · " + titled(scope)
	}
	if plan == "" {
		return name
	}
	detail := titled(plan)
	if strings.HasPrefix(strings.ToLower(detail), strings.ToLower(name)) {
		return detail
	}
	return name + " " + detail
}

// view is a window as the products see it: a scoped limit is a product of its own.
type view struct {
	*Estimate
	tier         tier
	plan, window string
	resets       time.Time
	dated        bool // a window measured directly: a converted one has no plain end time
}

type product struct{ provider, plan, window string }

func (v *view) product() product { return product{v.Provider, v.plan, v.window} }

func viewOf(e *Estimate, t tier) *view {
	v := &view{Estimate: e, tier: t, plan: e.Plan, window: e.Window}
	if scope := store.Scope(e.Window); scope != "" {
		v.plan, v.window = e.Plan+"+"+scope, store.Parent
	}
	if !strings.Contains(e.Reset, "~via~") {
		v.resets, v.dated = parseKey(e.Reset)
	}
	return v
}

func atOr(value, fallback float64) float64 {
	if value != 0 {
		return value
	}
	return fallback
}

type poolResult struct {
	usd, lower, upper float64
	windows, accounts int
}

func poolViews(rows []*view) poolResult {
	n := len(rows)
	usd, lower, upper, weights := make([]float64, n), make([]float64, n), make([]float64, n), make([]float64, n)
	accounts := map[string]bool{}
	for i, v := range rows {
		usd[i], lower[i], upper[i] = v.USD, atOr(v.Lower, v.USD), atOr(v.Upper, v.USD)
		weights[i] = max(v.Covered, 1e-9)
		accounts[v.Account] = true
	}
	return poolResult{WeightedQuantile(usd, weights, 0.5), WeightedQuantile(lower, weights, 0.5),
		WeightedQuantile(upper, weights, 0.5), n, len(accounts)}
}

func byProduct(rows []*view, pass func(*view) bool) (out ordered[product, []*view]) {
	for _, v := range rows {
		if v.dated && v.USD > 0 && pass(v) {
			list := out.at(v.product())
			*list = append(*list, v)
		}
	}
	return out
}

// productOrder is the products by name, then window, as sorted() leaves equal names.
func productOrder[V any](o ordered[product, V]) []int {
	order := make([]int, len(o.keys))
	for i := range order {
		order[i] = i
	}
	slices.SortStableFunc(order, func(a, b int) int {
		x, y := o.keys[a], o.keys[b]
		return cmp.Or(strings.Compare(productLabel(x.provider, x.plan), productLabel(y.provider, y.plan)), strings.Compare(x.window, y.window))
	})
	return order
}

// finished pools the windows of the last five weeks that reached a tier.
func finished(rows []*view, tierName string, now time.Time) []any {
	floor := now.Add(-35 * 24 * time.Hour)
	groups := byProduct(rows, func(v *view) bool {
		return v.tier.name == tierName && !v.resets.After(now) && !v.resets.Before(floor)
	})
	out := []any{}
	for _, i := range productOrder(groups) {
		p, members := groups.keys[i], groups.vals[i]
		r := poolViews(members)
		latest := ""
		for _, v := range members {
			latest = max(latest, v.Reset)
		}
		out = append(out, py.D("provider", p.provider, "plan", optional(p.plan), "product", productLabel(p.provider, p.plan),
			"window", p.window, "estimate_usd", r.usd, "lower_usd", r.lower, "upper_usd", r.upper, "window_count", r.windows,
			"account_count", r.accounts, "latest_completed_at", latest))
	}
	return out
}

// running pools each account's newest open weekly window.
func running(rows []*view, now time.Time) []any {
	type holder struct{ provider, plan, account string }
	var latest ordered[holder, *view]
	for _, v := range rows {
		if !v.dated || v.USD <= 0 || !v.resets.After(now) || v.window != store.Parent {
			continue
		}
		if seen := latest.at(holder{v.Provider, v.plan, v.Account}); *seen == nil || v.Latest > (*seen).Latest {
			*seen = v
		}
	}
	groups := byProduct(latest.vals, func(*view) bool { return true })
	out := []any{}
	for _, i := range productOrder(groups) {
		p, members := groups.keys[i], groups.vals[i]
		r := poolViews(members)
		covered := members[0].Covered
		for _, v := range members {
			covered = max(covered, v.Covered)
		}
		out = append(out, py.D("product", productLabel(p.provider, p.plan), "provider", p.provider, "plan", optional(p.plan),
			"window", p.window, "estimate_usd", r.usd, "lower_usd", r.lower, "upper_usd", r.upper, "window_count", r.windows,
			"account_count", r.accounts, "covered_quota_percent", covered))
	}
	return out
}

// trend pools the confirmed windows per product and period: a day, or a week for a weekly limit.
func trend(rows []*view, now time.Time) []any {
	type slot struct {
		product
		period string
	}
	var groups ordered[slot, []*view]
	for _, v := range rows {
		if !v.dated || v.USD <= 0 || v.tier.name != confirmed || v.resets.After(now) {
			continue
		}
		day := v.resets
		if minutes, known := windowMinutes[v.window]; !known || minutes >= 1440 {
			day = day.AddDate(0, 0, -(int(day.Weekday())+6)%7) // back to Monday
		}
		list := groups.at(slot{v.product(), day.Format("2006-01-02")})
		*list = append(*list, v)
	}
	order := make([]int, len(groups.keys))
	for i := range order {
		order[i] = i
	}
	slices.SortStableFunc(order, func(a, b int) int {
		x, y := groups.keys[a], groups.keys[b]
		return cmp.Or(strings.Compare(productLabel(x.provider, x.plan), productLabel(y.provider, y.plan)),
			strings.Compare(x.window, y.window), strings.Compare(x.period, y.period))
	})
	out := []any{}
	for _, i := range order {
		s := groups.keys[i]
		r := poolViews(groups.vals[i])
		out = append(out, py.D("product", productLabel(s.provider, s.plan), "provider", s.provider, "plan", optional(s.plan),
			"window", s.window, "period_start", s.period, "estimate_usd", r.usd, "window_count", r.windows, "account_count", r.accounts))
	}
	return out
}

// history is every measurement the dashboard shows (push.value_report).
func history(estimates []*Estimate, tiers map[Key]tier, now time.Time) *py.Dict {
	rows := make([]*view, 0, len(estimates))
	for _, e := range estimates {
		if e.QuotaSpan >= 0 {
			rows = append(rows, viewOf(e, tiers[e.Key]))
		}
	}
	slices.SortStableFunc(rows, func(a, b *view) int {
		return cmp.Or(strings.Compare(a.Provider, b.Provider), strings.Compare(a.Window, b.Window), strings.Compare(a.Reset, b.Reset))
	})
	windows := []any{}
	for _, v := range rows {
		windows = append(windows, v.dict().With("tier", v.tier.name, "reason", v.tier.reason, "product", productLabel(v.Provider, v.plan)))
	}
	return py.D("windows", windows, "products", finished(rows, confirmed, now), "products_likely", finished(rows, likely, now),
		"products_open", running(rows, now), "product_series", trend(rows, now))
}

// Reports is everything the dashboard displays, in the order a push sends it.
func Reports(db *store.DB) (*py.Dict, error) {
	points, err := store.Points(db)
	if err != nil {
		return nil, err
	}
	now := store.Now().UTC()
	direct, err := All(db, points, now)
	if err != nil {
		return nil, err
	}
	all := ratios(points)
	points = nil
	estimates := append(slices.Clone(direct), converted(direct, all)...)
	plans, err := store.AccountPlans(db)
	if err != nil {
		return nil, err
	}
	mix, err := store.ModelMix(db)
	if err != nil {
		return nil, err
	}
	tiers := make(map[Key]tier, len(estimates))
	for _, e := range estimates {
		tiers[e.Key] = classify(e, estimates)
	}
	groups := meters(estimates)
	ratioRows, windowRatios := []any{}, []any{}
	for _, r := range all {
		ratioRows = append(ratioRows, r.dict())
		windowRatios = append(windowRatios, py.D("provider", r.Provider, "account_id", optional(r.Account),
			"short_window", r.short, "long_window", r.long, "ratio", r.ratio, "per_long_window", 1/r.ratio))
	}
	current := py.D("current", rolling(estimates, groups), "regime_changes", regimes(groups),
		"divergences", divergences(estimates, all, plans), "window_ratios", windowRatios)
	measured := history(estimates, tiers, now)
	if err := store.SaveReport(db, "value", py.Dumps(measured, py.Style{})); err != nil {
		return nil, err
	}
	both := append(settled(direct, all, "weekly", now), settled(direct, all, "five_hour", now)...)
	series := py.D("estimator_version", Version, "settled", both, "ratios", ratioRows)

	type windowOf struct {
		account
		window, resets string // a weekly limit and a scoped limit inside it reset together
	}
	totals := map[windowOf]int64{}
	of := func(m *store.Mix) windowOf {
		w := windowOf{account: ownerOf(m), window: m.Window}
		if m.Resets != nil {
			w.resets = *m.Resets
		}
		return w
	}
	for i := range mix {
		totals[of(&mix[i])] += mix[i].Tokens
	}
	models := []any{}
	for i := range mix {
		m := &mix[i]
		models = append(models, py.D("provider", m.Provider, "account_id", m.Account, "window", m.Window, "resets_at", m.Resets,
			"model", m.Model, "total_tokens", m.Tokens, "share_percent", 100*float64(m.Tokens)/float64(totals[of(m)])))
	}
	seen := observations(estimates, mix)
	var providers []string
	for _, o := range seen {
		if !slices.Contains(providers, o.provider) {
			providers = append(providers, o.provider)
		}
	}
	slices.Sort(providers)
	fits := []any{}
	for _, name := range providers {
		fits = append(fits, solve(seen, name))
	}
	return py.D("current", current, "history", measured, "series", series, "models", py.D("models", models),
		"weights", py.D("providers", fits)), nil
}

// PoolInput is the part of a history report that pooling reads.
func PoolInput(history *py.Dict) *py.Dict {
	rows := []any{}
	for _, row := range history.Get("windows").([]any) {
		out := &py.Dict{}
		for _, name := range []string{"provider", "account_id", "plan", "window", "reset_key", "tier", "estimate_usd",
			"lower_usd", "upper_usd", "covered_quota_percent", "latest_observed_at"} {
			out.Set(name, row.(*py.Dict).Get(name))
		}
		rows = append(rows, out)
	}
	return py.D("windows", rows)
}
