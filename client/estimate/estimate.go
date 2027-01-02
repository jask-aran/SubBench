// Package estimate derives what a subscription's limits are worth from priced quota
// readings. It is a port of the Python client's regression.py, kernels.py, crosssolve.py,
// timeline.py, timeseries.py, products.py, weights.py and server/confidence.py. Those modules
// explain why each rule and constant is what it is: read them in src/subbench at commit
// 9be1366. ../main_test.go holds this package to their output, byte for byte.
//
// Every product that is then added to something is written float64(a*b). Go may otherwise
// fuse the two on arm64, and the last bit would differ between machines.
package estimate

import (
	"cmp"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"math"
	"slices"
	"strings"
	"time"

	"golang.org/x/crypto/blake2b"

	"github.com/jask-aran/SubBench/client/py"
	"github.com/jask-aran/SubBench/client/store"
)

const (
	minQuotaDelta          = 2.0
	minValuePerPoint       = 0.01
	unobservedQuotaPoints  = 5.0
	unobservedRateFraction = 0.25
	unobservedRateMinQuota = 5.0
	unobservedMinMinutes   = 30.0
	quotaCeiling           = 100.0
	unmeteredMinValue      = 0.25
	marginalSpan           = 20.0
	resetClusterMinutes    = 5.0
	meterResetDrop         = 50.0
	meterResetFloor        = 10.0
	meterResetCeiling      = 95.0
	partialRefillMinDrop   = 5.0
	partialRefillSpike     = 0.5
	excludedTolerance      = 0.01
	bootstrapSamples       = 200
	bootstrapSeed          = 20260826
	minBootstrapIntervals  = 8
	minRatioQuota          = 5.0
	policy                 = "closed-peer-reference-v3-unmetered-guard-bootstrap-band-v4-scoped-limits"
)

// Version identifies the estimator that produced a value: timeline.estimator_version, the
// digest of the Python repr of every constant that decides one.
var Version = func() string {
	material := "[('policy', '" + policy + "')"
	for _, c := range []struct {
		name  string
		value float64
	}{
		{"MIN_QUOTA_DELTA_PERCENT", minQuotaDelta}, {"MIN_VALUE_PER_QUOTA_POINT", minValuePerPoint},
		{"UNOBSERVED_QUOTA_POINTS", unobservedQuotaPoints}, {"UNOBSERVED_RATE_FRACTION", unobservedRateFraction},
		{"UNOBSERVED_RATE_MIN_QUOTA", unobservedRateMinQuota}, {"UNOBSERVED_MIN_MINUTES", unobservedMinMinutes},
		{"UNMETERED_MIN_VALUE_USD", unmeteredMinValue}, {"QUOTA_CEILING_PERCENT", quotaCeiling},
		{"MARGINAL_QUOTA_SPAN_PERCENT", marginalSpan}, {"RESET_CLUSTER_MINUTES", resetClusterMinutes},
		{"METER_RESET_DROP", meterResetDrop}, {"METER_RESET_FLOOR", meterResetFloor},
		{"METER_RESET_CEILING", meterResetCeiling}, {"PARTIAL_REFILL_MIN_DROP", partialRefillMinDrop},
		{"PARTIAL_REFILL_SPIKE_FRACTION", partialRefillSpike}, {"EXCLUDED_COST_TOLERANCE_USD", excludedTolerance},
		{"MAX_COST_AGE_MINUTES", store.MaxCostAge}, {"MIN_RATIO_QUOTA_PERCENT", minRatioQuota},
	} {
		material += ", ('" + c.name + "', " + py.Repr(c.value) + ")"
	}
	sum := sha256.Sum256([]byte(material + "]"))
	return hex.EncodeToString(sum[:])[:12]
}()

// Series is one provider, account, plan and window length: quota points that compare.
type Series struct{ Provider, Account, Plan, Window string }

// Key is one reset window of a series.
type Key struct {
	Series
	Reset string
}

// Estimate is what one reset window says a full limit is worth.
type Estimate struct {
	Key
	USD, Lower, Upper                      float64
	Observations, Slopes                   int
	QuotaSpan, ValueSpan                   float64
	Latest                                 string
	Marginal, MarginalLower, MarginalUpper *float64
	MarginalSlopes                         int
	MarginalSpan, Covered, Unobserved      float64
	Intervals                              int
}

func optional(text string) any {
	if text == "" {
		return nil
	}
	return text
}

func (e *Estimate) coverage() float64 {
	if total := e.Covered + e.Unobserved; total > 0 {
		return 100 * e.Covered / total
	}
	return 0
}

func (e *Estimate) stored() *py.Dict {
	return py.D("provider", e.Provider, "window", e.Window, "reset_key", e.Reset, "estimate_usd", e.USD,
		"lower_usd", e.Lower, "upper_usd", e.Upper, "observation_count", e.Observations, "slope_count", e.Slopes,
		"quota_span_percent", e.QuotaSpan, "api_value_span_usd", e.ValueSpan, "latest_observed_at", e.Latest,
		"account_id", optional(e.Account), "marginal_usd", e.Marginal, "marginal_lower_usd", e.MarginalLower,
		"marginal_upper_usd", e.MarginalUpper, "marginal_slope_count", e.MarginalSlopes,
		"marginal_span_percent", e.MarginalSpan, "covered_quota_percent", e.Covered,
		"unobserved_quota_percent", e.Unobserved, "plan", optional(e.Plan), "interval_count", e.Intervals)
}

func (e *Estimate) dict() *py.Dict { return e.stored().With("coverage_percent", e.coverage()) }

func restore(v py.Value) *Estimate {
	number := func(name string) float64 { return v.Get(name).Num() }
	whole := func(name string) int { n, _ := v.Get(name).Integer(); return int(n) }
	maybe := func(name string) *float64 {
		if !v.Get(name).IsNum() {
			return nil
		}
		f := number(name)
		return &f
	}
	text := func(name string) string { return v.Get(name).Text() }
	return &Estimate{
		Key: Key{Series{text("provider"), text("account_id"), text("plan"), text("window")}, text("reset_key")},
		USD: number("estimate_usd"), Lower: number("lower_usd"), Upper: number("upper_usd"),
		Observations: whole("observation_count"), Slopes: whole("slope_count"), QuotaSpan: number("quota_span_percent"),
		ValueSpan: number("api_value_span_usd"), Latest: text("latest_observed_at"), Marginal: maybe("marginal_usd"),
		MarginalLower: maybe("marginal_lower_usd"), MarginalUpper: maybe("marginal_upper_usd"),
		MarginalSlopes: whole("marginal_slope_count"), MarginalSpan: number("marginal_span_percent"),
		Covered: number("covered_quota_percent"), Unobserved: number("unobserved_quota_percent"),
		Intervals: whole("interval_count"),
	}
}

// ---------------------------------------------------------------- grouping

// parseKey reads a reset key. A split or converted key ("...~5", "...~via~five_hour") is no time.
func parseKey(key string) (time.Time, bool) {
	t, _, ok := py.FromISO(key)
	return t, ok
}

func resetKey(text string) string {
	t, aware, ok := py.FromISO(text)
	if !ok {
		return text
	}
	t = py.NearestMinute(t)
	if !aware {
		return t.Format("2006-01-02T15:04:05")
	}
	return py.ISO(t)
}

func pointKey(p *store.Point) string {
	if !p.HasResets {
		return "unknown"
	}
	return resetKey(p.Resets)
}

// clusterResets maps each reset key to the earliest within the clustering tolerance.
func clusterResets(keys []string) map[string]string {
	type parsed struct {
		at  time.Time
		key string
	}
	mapping := map[string]string{}
	var times []parsed
	for _, key := range keys {
		if _, ok := mapping[key]; ok {
			continue
		}
		mapping[key] = key
		if at, ok := parseKey(key); ok {
			times = append(times, parsed{at, key})
		}
	}
	slices.SortFunc(times, func(a, b parsed) int {
		if c := a.at.Compare(b.at); c != 0 {
			return c
		}
		return strings.Compare(a.key, b.key)
	})
	var anchor *parsed
	for i := range times {
		if anchor == nil || times[i].at.Sub(anchor.at).Seconds() > resetClusterMinutes*60 {
			anchor = &times[i]
		}
		mapping[times[i].key] = anchor.key
	}
	return mapping
}

// reading is one point of a window, with the meter made cumulative.
type reading struct {
	observed             string
	used, cost, excluded float64
}

type group struct {
	key   Key
	rows  []reading
	print string // of the evidence: the same readings give the same estimate
}

// ordered keeps groups in the order their keys first appeared.
type ordered[K comparable, V any] struct {
	index map[K]int
	keys  []K
	vals  []V
}

func (o *ordered[K, V]) at(key K) *V {
	if i, ok := o.index[key]; ok {
		return &o.vals[i]
	}
	if o.index == nil {
		o.index = map[K]int{}
	}
	o.index[key] = len(o.keys)
	o.keys = append(o.keys, key)
	var zero V
	o.vals = append(o.vals, zero)
	return &o.vals[len(o.vals)-1]
}

func groupPoints(points []store.Point) []*group {
	var bySeries ordered[Series, []string]
	keys := make([]string, len(points))
	memo := map[string]string{}
	for i := range points {
		p := &points[i]
		key, ok := memo[p.Resets]
		if !ok || !p.HasResets {
			key = pointKey(p)
			if p.HasResets {
				memo[p.Resets] = key
			}
		}
		keys[i] = key
		list := bySeries.at(Series{p.Provider, p.Account, p.Plan, p.Window})
		*list = append(*list, key)
	}
	clusters := map[Series]map[string]string{}
	for i, series := range bySeries.keys {
		clusters[series] = clusterResets(bySeries.vals[i])
	}
	var groups ordered[Key, []reading]
	for i := range points {
		p := &points[i]
		series := Series{p.Provider, p.Account, p.Plan, p.Window}
		rows := groups.at(Key{series, clusters[series][keys[i]]})
		*rows = append(*rows, reading{p.Observed, p.Used, p.Cost, p.Excluded})
	}
	var split ordered[Key, *group]
	for i, key := range groups.keys {
		for _, part := range unlabelledResets(key.Reset, groups.vals[i]) {
			addBackRefills(part.rows)
			whole := Key{key.Series, part.reset}
			*split.at(whole) = &group{key: whole, rows: part.rows}
		}
	}
	for _, g := range split.vals {
		g.print = fingerprint(g.rows)
	}
	return split.vals
}

type segment struct {
	reset string
	rows  []reading
}

// unlabelledResets splits a window where the meter emptied without a new end date.
func unlabelledResets(reset string, rows []reading) []segment {
	slices.SortStableFunc(rows, func(a, b reading) int { return strings.Compare(a.observed, b.observed) })
	var cuts []int
	for i := 1; i < len(rows); i++ {
		if rows[i-1].used-rows[i].used >= meterResetDrop && rows[i].used <= meterResetFloor && !ceilingGlitch(rows, i) {
			cuts = append(cuts, i)
		}
	}
	var out []segment
	start, taken := 0, map[string]bool{reset: true}
	for _, cut := range cuts {
		end := resetKey(rows[cut].observed)
		if taken[end] {
			end = fmt.Sprintf("%s~%d", end, cut)
		}
		taken[end] = true
		out = append(out, segment{end, rows[start:cut:cut]})
		start = cut
	}
	return append(out, segment{reset, rows[start:]})
}

// ceilingGlitch is a 100% reading that collapses back to a meter that was near empty.
func ceilingGlitch(rows []reading, drop int) bool {
	start := drop - 1
	for start > 0 && rows[start-1].used >= meterResetCeiling {
		start--
	}
	if rows[start].used < meterResetCeiling {
		return false
	}
	return start == 0 || rows[start-1].used <= meterResetFloor+15
}

// addBackRefills makes a meter cumulative across partial refills.
func addBackRefills(rows []reading) {
	offset := 0.0
	offsets := make([]float64, len(rows))
	for i := 1; i < len(rows); i++ {
		if drop := rows[i-1].used - rows[i].used; drop >= partialRefillMinDrop && !ceilingGlitch(rows, i) {
			rise := 0.0
			if i >= 2 {
				rise = rows[i-1].used - rows[i-2].used
			}
			if rise < drop*partialRefillSpike {
				offset += drop
			}
		}
		offsets[i] = offset
	}
	if offset != 0 {
		for i := range rows {
			if offsets[i] != 0 {
				rows[i].used += offsets[i]
			}
		}
	}
}

func digest() func(write string) string {
	hash, err := blake2b.New(16, nil)
	if err != nil {
		panic(err)
	}
	return func(write string) string {
		if write == "" {
			return hex.EncodeToString(hash.Sum(nil))
		}
		hash.Write([]byte(write))
		return ""
	}
}

// fingerprint is kernels.fingerprint: stored, so both clients must spell it alike.
func fingerprint(rows []reading) string {
	d := digest()
	for _, r := range rows {
		line := r.observed + "|" + py.Repr(r.used) + "|" + py.Repr(r.cost)
		if r.excluded != 0 {
			line += "|" + py.Repr(r.excluded)
		}
		d(line + "\n")
	}
	return d("")
}

// ---------------------------------------------------------------- pairs

// unobserved counts, before each reading, the intervals whose spend was never recorded
// here, and totals the quota that advanced and how much of it advanced unmeasured.
func unobserved(rows []reading, reference *float64) (counts []int, advanced, unmeasured float64) {
	n := len(rows)
	elapsed := make([]float64, n)
	var anchor time.Time
	anchored := false
	for i, r := range rows {
		at, _, ok := py.FromISO(r.observed)
		if !ok {
			elapsed[i] = math.NaN()
			continue
		}
		if !anchored {
			anchor, anchored = at, true
		}
		elapsed[i] = float64(at.Sub(anchor).Microseconds()) / 1e6 / 60
	}
	below := make([]int, n+1)
	for i, r := range rows {
		below[i+1] = below[i]
		if r.used < quotaCeiling {
			below[i+1]++
		}
	}
	flagged := make([]bool, max(n-1, 0))
	furthest := -1
	rated := reference != nil && *reference != 0
	limit := 0.0
	if rated {
		limit = *reference * unobservedRateFraction
	}
	for start := 0; start < n-1; start++ {
		from := rows[start]
		for end := n - 1; end > start && end > furthest; end-- { // only a further reach adds anything
			quota, value := rows[end].used-from.used, rows[end].cost-from.cost
			hit := quota >= unobservedQuotaPoints && value < quota*minValuePerPoint
			if !hit && rated && quota >= unobservedRateMinQuota {
				hit = value/(quota/100) < limit
			}
			if !hit && from.used >= quotaCeiling && quota <= 0 && value >= unmeteredMinValue &&
				rows[end].used >= quotaCeiling && below[end+1] == below[start] {
				hit = true
			}
			if hit && elapsed[end]-elapsed[start] < unobservedMinMinutes { // false when either is undated
				hit = false
			}
			if hit {
				furthest = end
			}
		}
		flagged[start] = furthest > start
	}
	for i := 0; i < n-1; i++ {
		if math.Abs(rows[i+1].excluded-rows[i].excluded) > excludedTolerance {
			flagged[i] = true
		}
	}
	counts = make([]int, n)
	for i := 0; i < n-1; i++ {
		quota := rows[i+1].used - rows[i].used
		if quota > 0 {
			advanced += quota
			if flagged[i] {
				unmeasured += quota
			}
		} else if quota < 0 {
			// A spike that reversed was counted as advance on the way up. Take it back.
			back := -quota
			take := min(unmeasured, back)
			unmeasured -= take
			advanced -= take
			advanced = max(0, advanced-(back-take))
		}
		counts[i+1] = counts[i]
		if flagged[i] {
			counts[i+1]++
		}
	}
	return counts, advanced, unmeasured
}

// pair is two readings far enough apart to give a rate. order is its place among the pairs
// as they were made, which settles equal slopes as a stable sort would.
type pair struct {
	slope, quota float64
	order        uint64
}

func (p pair) left() int  { return int(p.order >> 20 & (1<<20 - 1)) }
func (p pair) right() int { return int(p.order & (1<<20 - 1)) }

func validPairs(out []pair, rows []reading, counts []int, member int) []pair {
	for start := range rows {
		from := rows[start]
		for end := start + 1; end < len(rows) && counts[end] == counts[start]; end++ {
			quota, value := rows[end].used-from.used, rows[end].cost-from.cost
			if quota >= minQuotaDelta && value > 0 {
				out = append(out, pair{value / (quota / 100), quota, uint64(member)<<40 | uint64(start)<<20 | uint64(end)})
			}
		}
	}
	return out
}

func quotaSum(pairs []pair) float64 {
	var s py.Summer
	for i := range pairs {
		s.Add(pairs[i].quota)
	}
	return s.Total()
}

func sortPairs(pairs []pair) {
	slices.SortFunc(pairs, func(a, b pair) int {
		if a.slope != b.slope {
			return cmp.Compare(a.slope, b.slope)
		}
		return cmp.Compare(a.order, b.order)
	})
}

// quantiles are the weighted quantiles of sorted pairs, at rising probabilities.
func quantiles(pairs []pair, probabilities ...float64) []float64 {
	total := quotaSum(pairs)
	out := make([]float64, len(probabilities))
	for i := range out {
		out[i] = pairs[len(pairs)-1].slope
	}
	next, running := 0, 0.0
	for i := range pairs {
		running += pairs[i].quota
		for next < len(probabilities) && running >= total*probabilities[next] {
			out[next] = pairs[i].slope
			next++
		}
	}
	return out
}

// WeightedQuantile is regression.weighted_quantile.
func WeightedQuantile(values, weights []float64, probability float64) float64 {
	order := make([]int, len(values))
	for i := range order {
		order[i] = i
	}
	slices.SortStableFunc(order, func(a, b int) int { return cmp.Compare(values[a], values[b]) })
	var total py.Summer
	for _, i := range order {
		total.Add(weights[i])
	}
	if total.Total() <= 0 {
		return py.Median(values)
	}
	threshold, running := total.Total()*probability, 0.0
	for _, i := range order {
		if running += weights[i]; running >= threshold {
			return values[i]
		}
	}
	return values[order[len(order)-1]]
}

// ---------------------------------------------------------------- one window

type block struct{ quota, value float64 }

// independent is the window as consecutive (quota, value) blocks: evidence counted once.
func independent(rows []reading, counts []int) []block {
	var blocks []block
	start := 0
	for i := 1; i < len(rows); i++ {
		quota := rows[i].used - rows[start].used
		if counts[i] > counts[i-1] || quota < 0 {
			start = i
			continue
		}
		if value := rows[i].cost - rows[start].cost; quota >= minQuotaDelta && value > 0 {
			blocks = append(blocks, block{quota, value})
			start = i
		}
	}
	return blocks
}

func bootstrap(blocks []block) (lower, upper float64, ok bool) {
	if len(blocks) < minBootstrapIntervals {
		return 0, 0, false
	}
	random := py.NewRandom(bootstrapSeed)
	rates := make([]float64, 0, bootstrapSamples)
	for range bootstrapSamples {
		var quota, value float64
		for range blocks {
			drawn := blocks[random.Below(len(blocks))]
			quota += drawn.quota
			value += drawn.value
		}
		if quota > 0 {
			rates = append(rates, value/(quota/100))
		}
	}
	if len(rates) == 0 {
		return 0, 0, false
	}
	slices.Sort(rates)
	pick := func(p float64) float64 {
		return rates[min(int(float64(p*float64(len(rates)-1))+0.5), len(rates)-1)]
	}
	return pick(0.10), pick(0.90), true
}

func compute(g *group, reference *float64) *Estimate {
	rows := g.rows
	counts, advanced, unmeasured := unobserved(rows, reference)
	pairs := validPairs(nil, rows, counts, 0)
	if len(pairs) == 0 {
		return nil
	}
	e := &Estimate{Key: g.key, Observations: len(rows), Slopes: len(pairs), Latest: rows[len(rows)-1].observed,
		Covered: advanced - unmeasured, Unobserved: unmeasured}
	latest := math.Inf(-1)
	for _, p := range pairs {
		latest = max(latest, rows[p.right()].used)
	}
	threshold, earliest := latest-marginalSpan, math.Inf(1)
	var recent []pair
	for _, p := range pairs {
		if used := rows[p.left()].used; used >= threshold {
			recent = append(recent, p)
			earliest = min(earliest, used)
		}
	}
	if len(recent) > 0 {
		sortPairs(recent)
		q := quantiles(recent, 0.10, 0.5, 0.90)
		e.MarginalLower, e.Marginal, e.MarginalUpper = &q[0], &q[1], &q[2]
		e.MarginalSlopes, e.MarginalSpan = len(recent), latest-earliest
	}
	sortPairs(pairs)
	e.USD = quantiles(pairs, 0.5)[0]
	blocks := independent(rows, counts)
	if lower, upper, ok := bootstrap(blocks); ok {
		e.Lower, e.Upper, e.Intervals = lower, upper, len(blocks)
	}
	low, high, cheap, dear := rows[0].used, rows[0].used, rows[0].cost, rows[0].cost
	for _, r := range rows[1:] {
		low, high, cheap, dear = min(low, r.used), max(high, r.used), min(cheap, r.cost), max(dear, r.cost)
	}
	e.QuotaSpan, e.ValueSpan = high-low, dear-cheap
	return e
}

// ---------------------------------------------------------------- reference rates

// pool is what one target asked of its peers (regression.PeerPool).
type pool struct {
	totals             []float64
	above, upTo, slope float64
}

// threshold sums the series in its own order, the target's weight in place, as pooling does.
func threshold(totals []float64, own float64, position int) float64 {
	return (py.Sum(slices.Insert(slices.Clone(totals), position, own)) - own) * 0.5
}

func (g *group) pairs(out []pair, member int) []pair {
	counts, _, _ := unobserved(g.rows, nil)
	return validPairs(out, g.rows, counts, member)
}

// reference is the rate the peers of a window imply, nil when they have none. saved is a
// pool kept from an earlier cycle; the pool that answered is returned.
func reference(target *group, peers []*group, position int, saved *pool) (*float64, *pool) {
	own := quotaSum(target.pairs(nil, 0))
	if saved != nil {
		if t := threshold(saved.totals, own, position); t <= 0 {
			return nil, saved
		} else if saved.above < t && t <= saved.upTo {
			return &saved.slope, saved
		}
	}
	var pairs []pair
	totals := make([]float64, len(peers))
	for i, peer := range peers {
		from := len(pairs)
		pairs = peer.pairs(pairs, i)
		totals[i] = quotaSum(pairs[from:])
	}
	t := threshold(totals, own, position)
	if t <= 0 {
		return nil, &pool{totals: totals}
	}
	sortPairs(pairs)
	running := 0.0
	for i := range pairs {
		before := running
		if running += pairs[i].quota; running >= t {
			found := &pool{totals, before, running, pairs[i].slope}
			return &found.slope, found
		}
	}
	// Rounding put the threshold past the last peer. The answer is then the series' largest slope.
	last := pairs[len(pairs)-1].slope
	for _, p := range target.pairs(nil, 0) {
		last = max(last, p.slope)
	}
	return &last, nil
}

func closed(key string, now time.Time) bool {
	at, ok := parseKey(key)
	return ok && !at.After(now)
}

// All is every window's estimate, newest evidence first. Closed windows whose evidence and
// peers are unchanged are read back from the database.
func All(db *store.DB, points []store.Point, now time.Time) ([]*Estimate, error) {
	saved, err := loadSaved(db)
	if err != nil {
		return nil, err
	}
	var bySeries ordered[Series, []*group]
	for _, g := range groupPoints(points) {
		members := bySeries.at(g.key.Series)
		*members = append(*members, g)
	}
	var estimates []*Estimate
	for s, series := range bySeries.keys {
		members := bySeries.vals[s]
		done := make([]bool, len(members))
		for i, g := range members {
			done[i] = closed(g.key.Reset, now)
		}
		for i, g := range members {
			var peers []*group
			position := 0
			prints := digest()
			for j, peer := range members {
				if j == i {
					position = len(peers)
				} else if done[j] && (!done[i] || peer.key.Reset < g.key.Reset) {
					peers = append(peers, peer)
					prints(peer.print + "\n")
				}
			}
			peerPrint := prints("")
			known, ok := saved.windows[g.key]
			if !ok || known.evidence != g.print || known.peers != peerPrint {
				var kept *pool
				if p := saved.pools[series]; !done[i] && p.pool != nil && p.peers == peerPrint {
					kept = p.pool
				}
				rate, used := reference(g, peers, position, kept)
				if !done[i] && used != nil && used != kept {
					saved.keepPool(series, peerPrint, used)
				}
				known.estimate = compute(g, rate)
				if done[i] {
					saved.keepWindow(g.key, g.print, peerPrint, known.estimate)
				}
			}
			if known.estimate != nil {
				estimates = append(estimates, known.estimate)
			}
		}
	}
	slices.SortStableFunc(estimates, func(a, b *Estimate) int { return strings.Compare(b.Latest, a.Latest) })
	return estimates, saved.flush(db)
}
