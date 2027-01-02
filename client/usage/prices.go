// Package usage reads what Claude Code, Codex and OpenCode logged and prices it. It
// counts and prices as ccusage 20 does (src/subbench/logs.py at commit 9be1366 has the reasons).
package usage

import (
	_ "embed"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/jask-aran/SubBench/client/py"
)

//go:embed data/prices.json
var bundledPrices []byte

//go:embed data/prices_fallback.json
var fallbackPrices []byte

const (
	litellmURL            = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json"
	priceRefresh          = 24 * time.Hour
	defaultLongContext    = 200_000
	cacheWrite1hMultipler = 2.0
)

var priceName = regexp.MustCompile(`^(claude|gpt|o\d|codex|chatgpt)`)

// Rate is what one model's tokens cost. A nil rate means the model has none of its own.
type Rate struct {
	Input, Output, CacheCreate, CacheRead                     float64
	CacheReadExplicit                                         bool
	InputAbove, OutputAbove, CacheCreateAbove, CacheReadAbove *float64
	Threshold                                                 *int64 // Claude: a whole request past this pays the long rates
	SplitThreshold                                            int64  // Codex: a request's input past this is long-context
	Fast, Flex, Ultrafast                                     float64
}

func rateFrom(row py.Value) *Rate {
	number := func(name string, fallback float64) float64 {
		if v := row.Get(name); v.IsNum() {
			return v.Num()
		}
		return fallback
	}
	optional := func(name string) *float64 {
		if v := row.Get(name); v.IsNum() {
			f := v.Num()
			return &f
		}
		return nil
	}
	r := &Rate{
		Input: number("input", 0), Output: number("output", 0),
		CacheCreate: number("cache_create", 0), CacheRead: number("cache_read", 0), CacheReadExplicit: true,
		InputAbove: optional("input_above"), OutputAbove: optional("output_above"),
		CacheCreateAbove: optional("cache_create_above"), CacheReadAbove: optional("cache_read_above"),
		SplitThreshold: defaultLongContext,
		Fast:           number("fast", 1), Flex: number("flex", 1), Ultrafast: number("ultrafast", 1),
	}
	if v := row.Get("cache_read_explicit"); v.Kind == py.Bool {
		r.CacheReadExplicit = v.True()
	}
	if n, ok := row.Get("threshold").Integer(); ok {
		r.Threshold = &n
	}
	if n, ok := row.Get("split_threshold").Integer(); ok {
		r.SplitThreshold = n
	}
	return r
}

func table(data []byte) map[string]*Rate {
	parsed, err := py.Parse(data)
	if err != nil {
		panic("embedded price table: " + err.Error())
	}
	models := parsed.Get("models")
	out := make(map[string]*Rate, len(models.Items))
	for i, name := range models.Names() {
		out[name] = rateFrom(models.Items[i])
	}
	return out
}

func fromLitellm(data py.Value) map[string]*Rate {
	rates := map[string]*Rate{}
	for i, name := range data.Names() {
		row := data.Items[i]
		if row.Kind != py.Object || strings.Contains(name, "/") || !priceName.MatchString(name) {
			continue
		}
		if p := row.Get("litellm_provider").Text(); p != "anthropic" && p != "openai" {
			continue
		}
		number := func(key string) *float64 {
			if v := row.Get(key); v.IsNum() {
				f := v.Num()
				return &f
			}
			return nil
		}
		base := number("input_cost_per_token")
		if base == nil {
			continue
		}
		r := &Rate{Input: *base, CacheCreate: *base * 1.25, CacheRead: *base, SplitThreshold: defaultLongContext,
			InputAbove:       number("input_cost_per_token_above_200k_tokens"),
			OutputAbove:      number("output_cost_per_token_above_200k_tokens"),
			CacheCreateAbove: number("cache_creation_input_token_cost_above_200k_tokens"),
			CacheReadAbove:   number("cache_read_input_token_cost_above_200k_tokens"),
			Fast:             1, Flex: 1, Ultrafast: 1}
		if v := number("output_cost_per_token"); v != nil {
			r.Output = *v
		}
		if v := number("cache_creation_input_token_cost"); v != nil && *v != 0 {
			r.CacheCreate = *v
		}
		if v := number("cache_read_input_token_cost"); v != nil {
			r.CacheRead, r.CacheReadExplicit = *v, true
		}
		rates[name] = r
	}
	return rates
}

func priceCache() string {
	base := os.Getenv("XDG_CACHE_HOME")
	if base == "" {
		base = filepath.Join(Home(), ".cache")
	}
	return filepath.Join(Expand(base), "subbench", "litellm.json")
}

// extraRates are LiteLLM's rows for models the bundled table lacks: today's cache, a fetch,
// or an old cache.
func extraRates(fetch func(url string) ([]byte, error)) map[string]*Rate {
	if os.Getenv("SUBBENCH_OFFLINE") != "" {
		return nil
	}
	path := priceCache()
	var cached py.Value
	if data, err := os.ReadFile(path); err == nil {
		if parsed, err := py.Parse(data); err == nil {
			cached = parsed
			if info, err := os.Stat(path); err == nil && time.Since(info.ModTime()) < priceRefresh {
				return fromLitellm(cached)
			}
		}
	}
	if data, err := fetch(litellmURL); err == nil {
		if fresh, err := py.Parse(data); err == nil && fresh.Kind == py.Object && len(fresh.Items) > 0 {
			slim := &py.Dict{}
			for i, name := range fresh.Names() {
				if fresh.Items[i].Kind == py.Object && !strings.Contains(name, "/") && priceName.MatchString(name) {
					slim.Set(name, fresh.Items[i])
				}
			}
			text := py.Dumps(slim, py.Style{SortKeys: true})
			if os.MkdirAll(filepath.Dir(path), 0o755) == nil {
				_ = os.WriteFile(path, text, 0o644)
			}
			if parsed, err := py.Parse(text); err == nil {
				return fromLitellm(parsed)
			}
		}
	}
	return fromLitellm(cached)
}

// Prices looks models up, and remembers the ones it has no price for.
type Prices struct {
	Table   map[string]*Rate
	Unknown map[string]bool
	found   map[string]*Rate
}

func NewPrices(rates map[string]*Rate) *Prices {
	return &Prices{Table: rates, Unknown: map[string]bool{}, found: map[string]*Rate{}}
}

func BundledPrices() *Prices { return NewPrices(table(bundledPrices)) }

// DefaultPrices is the bundled table over LiteLLM's extra models over the fallback rows.
func DefaultPrices(fetch func(url string) ([]byte, error)) *Prices {
	rates := table(fallbackPrices)
	for name, rate := range extraRates(fetch) {
		rates[name] = rate
	}
	for name, rate := range table(bundledPrices) {
		rates[name] = rate
	}
	return NewPrices(rates)
}

var (
	dated    = regexp.MustCompile(`-\d{8}$|-\d{4}-\d{2}-\d{2}$`)
	versiond = regexp.MustCompile(`\d`)
)

func (p *Prices) lookup(model string) *Rate {
	candidates := []string{model, strings.ToLower(model)}
	for _, c := range candidates[:2] {
		candidates = append(candidates, dated.ReplaceAllString(c, ""))
	}
	for _, c := range candidates[:4] {
		if i := strings.IndexAny(c, "[@"); i >= 0 {
			c = c[:i]
		}
		candidates = append(candidates, c)
	}
	for _, name := range candidates {
		if rate := p.Table[name]; rate != nil {
			return rate
		}
	}
	base, best := candidates[len(candidates)-1], ""
	for name := range p.Table { // two prefixes of one name with equal length are the same name
		if len(name) > len(best) && versiond.MatchString(name) &&
			(strings.HasPrefix(base, name+"-") || strings.HasPrefix(base, name+".")) {
			best = name
		}
	}
	return p.Table[best]
}

func (p *Prices) Rate(model string) *Rate {
	if model == "" {
		return nil
	}
	rate, ok := p.found[model]
	if !ok {
		rate = p.lookup(model)
		p.found[strings.Clone(model)] = rate
	}
	if rate == nil {
		p.Unknown[model] = true
	}
	return rate
}

func (p *Prices) UnknownNames() []string {
	names := make([]string, 0, len(p.Unknown))
	for name := range p.Unknown {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// Tokens is one Claude request's usage by price class.
type Tokens struct{ Input, Write5m, Write1h, Read, Output int64 }

func (p *Prices) cost(model string, t Tokens, fast bool) float64 {
	rate := p.Rate(model)
	if rate == nil {
		return 0
	}
	multiplier := 1.0
	if fast {
		multiplier = rate.Fast
	}
	return claudeCost(rate, t) * multiplier
}

// times is tokens*rate, rounded before anything is added to it. Without the conversion Go
// may fuse the product into the addition on arm64, and the last bit would differ by machine.
func times(tokens int64, rate float64) float64 { return float64(float64(tokens) * rate) }

func tiered(tokens int64, base float64, above *float64) float64 {
	if tokens == 0 {
		return 0
	}
	if above != nil && tokens > defaultLongContext {
		return times(defaultLongContext, base) + times(tokens-defaultLongContext, *above)
	}
	return times(tokens, base)
}

func claudeCost(r *Rate, t Tokens) float64 {
	oneHour := r.Input * cacheWrite1hMultipler
	var oneHourAbove *float64
	if r.InputAbove != nil {
		v := *r.InputAbove * cacheWrite1hMultipler
		oneHourAbove = &v
	}
	if r.Threshold != nil {
		long := t.Input+t.Read+t.Write5m+t.Write1h > *r.Threshold
		pick := func(base float64, above *float64) float64 {
			if long && above != nil {
				return *above
			}
			return base
		}
		return times(t.Input, pick(r.Input, r.InputAbove)) +
			times(t.Output, pick(r.Output, r.OutputAbove)) +
			times(t.Write5m, pick(r.CacheCreate, r.CacheCreateAbove)) +
			times(t.Write1h, pick(oneHour, oneHourAbove)) +
			times(t.Read, pick(r.CacheRead, r.CacheReadAbove))
	}
	return tiered(t.Input, r.Input, r.InputAbove) +
		tiered(t.Output, r.Output, r.OutputAbove) +
		tiered(t.Write5m, r.CacheCreate, r.CacheCreateAbove) +
		tiered(t.Write1h, oneHour, oneHourAbove) +
		tiered(t.Read, r.CacheRead, r.CacheReadAbove)
}

// bucket is Codex usage summed over requests, the long-context requests' share kept apart.
type bucket struct{ input, cached, creation, output, longInput, longCached, longCreation, longOutput int64 }

func (b *bucket) add(u Usage, long bool) {
	b.input += u[0]
	b.cached += u[1]
	b.creation += u[2]
	b.output += u[3]
	if long {
		b.longInput += u[0]
		b.longCached += u[1]
		b.longCreation += u[2]
		b.longOutput += u[3]
	}
}

func (b bucket) plus(o bucket) bucket {
	return bucket{b.input + o.input, b.cached + o.cached, b.creation + o.creation, b.output + o.output,
		b.longInput + o.longInput, b.longCached + o.longCached, b.longCreation + o.longCreation, b.longOutput + o.longOutput}
}

func (b bucket) minus(o bucket) bucket {
	return bucket{max(0, b.input-o.input), max(0, b.cached-o.cached), max(0, b.creation-o.creation), max(0, b.output-o.output),
		max(0, b.longInput-o.longInput), max(0, b.longCached-o.longCached), max(0, b.longCreation-o.longCreation), max(0, b.longOutput-o.longOutput)}
}

func or(value *float64, fallback float64) float64 {
	if value != nil {
		return *value
	}
	return fallback
}

func bucketCost(u bucket, r *Rate) float64 {
	read := r.Input
	if r.CacheReadExplicit {
		read = r.CacheRead
	}
	longInputRate, longOutputRate := or(r.InputAbove, r.Input), or(r.OutputAbove, r.Output)
	longRead := longInputRate
	if r.CacheReadExplicit {
		longRead = or(r.CacheReadAbove, read)
	}
	longCreationRate := or(r.CacheCreateAbove, r.CacheCreate)
	longInput := min(u.longInput, u.input)
	longCached := min(u.longCached, u.cached, longInput)
	longCreation := min(u.longCreation, u.creation, max(0, longInput-longCached))
	longOutput := min(u.longOutput, u.output)
	shortCached, shortCreation := max(0, u.cached-longCached), max(0, u.creation-longCreation)
	shortPlain := max(0, max(0, u.input-longInput)-(shortCached+shortCreation))
	longPlain := max(0, longInput-(longCached+longCreation))
	return times(shortPlain, r.Input) + times(shortCached, read) + times(shortCreation, r.CacheCreate) +
		times(u.output-longOutput, r.Output) +
		times(longPlain, longInputRate) + times(longCached, longRead) +
		times(longCreation, longCreationRate) + times(longOutput, longOutputRate)
}

// Tier is the service tier a Codex request was recorded under.
type Tier uint8

const (
	NoTier Tier = iota
	Standard
	Fast
	Flex
	Ultrafast
)

type tieredBucket struct {
	total    bucket
	recorded [5]bucket // by Tier
}

func (b *tieredBucket) add(u Usage, long bool, tier Tier) {
	b.total.add(u, long)
	if tier != NoTier {
		b.recorded[tier].add(u, long)
	}
}

func codexCost(u *tieredBucket, r *Rate, unrecorded Tier) float64 {
	recorded := u.recorded
	known := recorded[Standard].plus(recorded[Flex]).plus(recorded[Fast]).plus(recorded[Ultrafast])
	if unrecorded != Standard {
		recorded[unrecorded] = recorded[unrecorded].plus(u.total.minus(known))
	}
	return bucketCost(u.total, r) +
		float64(bucketCost(recorded[Flex], r)*(r.Flex-1)) +
		float64(bucketCost(recorded[Fast], r)*(r.Fast-1)) +
		float64(bucketCost(recorded[Ultrafast], r)*(r.Ultrafast-1))
}
