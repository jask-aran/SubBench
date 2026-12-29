package usage

import (
	"bytes"
	"io"
	"math"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/BurntSushi/toml"
	"github.com/klauspost/compress/zstd"

	"github.com/jask-aran/SubBench/client/py"
)

const (
	fallbackModel = "gpt-5"
	autoReview    = "codex-auto-review"
	burstPauseMs  = 1000
)

// ccusage's codex-auto-review-fallbacks.json: the model behind the alias from each date.
var autoReviewModels = [][2]string{
	{"2026-07-30", "gpt-5.6-luna"}, {"2026-03-05", "gpt-5.4"}, {"2026-02-05", "gpt-5.3-codex"},
	{"2025-12-11", "gpt-5.2-codex"}, {"2025-11-13", "gpt-5.1-codex"}, {"2025-09-15", "gpt-5-codex"},
	{"2025-08-07", "gpt-5"},
}

var tierNames = map[string]Tier{"default": Standard, "standard": Standard, "fast": Fast, "priority": Fast,
	"flex": Flex, "ultrafast": Ultrafast}

// Usage is input, cached, cache creation, output, reasoning, total.
type Usage [6]int64

func (u Usage) hasTokens() bool { return u[0]|u[1]|u[2]|u[3]|u[4] != 0 }

func (u Usage) normalized() Usage {
	u[1] = min(u[1], u[0])
	u[2] = min(u[2], max(0, u[0]-u[1]))
	return u
}

func (u Usage) since(previous *Usage) Usage {
	if previous != nil {
		for i := range u {
			u[i] = max(0, u[i]-previous[i])
		}
	}
	return u.normalized()
}

// lossyCount is serde's lossy u64: a whole number, a whole float, or a numeric string.
func lossyCount(v py.Value) (int64, bool) {
	switch v.Kind {
	case py.Int:
		n, ok := v.Integer()
		return n, ok && n >= 0
	case py.Float:
		f := v.Num()
		return int64(f), f >= 0 && f == math.Trunc(f) && !math.IsInf(f, 0)
	case py.Str:
		n, err := strconv.ParseInt(strings.TrimSpace(v.Text()), 10, 64)
		return n, err == nil && n >= 0
	}
	return 0, false
}

func rawUsage(v py.Value) (u Usage, ok bool) {
	if v.Kind != py.Object {
		return u, false
	}
	get := func(names ...string) int64 {
		for _, name := range names {
			if n, ok := lossyCount(v.Get(name)); ok {
				return n
			}
		}
		return 0
	}
	u[0] = get("input_tokens", "prompt_tokens", "input")
	u[3] = get("output_tokens", "completion_tokens", "output")
	u[4] = get("reasoning_output_tokens", "reasoning_tokens")
	u[1] = min(get("cached_input_tokens", "cache_read_input_tokens", "cached_tokens"), u[0])
	u[2] = min(get("cache_write_input_tokens", "cache_creation_input_tokens"), max(0, u[0]-u[1]))
	if u[5] = get("total_tokens"); u[5] == 0 {
		u[5] = u[0] + u[3]
	}
	return u, true
}

func modelOf(v py.Value) string {
	for _, name := range []string{"model", "model_name"} {
		if text := strings.TrimSpace(v.Get(name).Text()); text != "" {
			return text
		}
	}
	return strings.TrimSpace(v.Get("metadata").Get("model").Text())
}

func formatMillis(ms int64) string {
	return time.UnixMilli(ms).UTC().Format("2006-01-02T15:04:05.000Z")
}

func epochText(v py.Value) string {
	n, ok := v.Integer()
	if !ok || n < 0 {
		return ""
	}
	if n <= 10_000_000_000 {
		n *= 1000
	}
	return formatMillis(n)
}

func normalizeTimestamp(v py.Value) string {
	if v.IsStr() {
		if ms, ok := parseMillis(v.Text()); ok {
			return formatMillis(ms)
		}
		return ""
	}
	return epochText(v)
}

func sessionTimestamp(v py.Value) string {
	if v.IsStr() {
		return strings.TrimSpace(v.Text())
	}
	return epochText(v)
}

func validDate(text string) string {
	if len(text) < 10 {
		return ""
	}
	if _, err := time.Parse("2006-01-02", text[:10]); err != nil {
		return ""
	}
	return text[:10]
}

func rawOrNormalized(v py.Value) string {
	if v.IsStr() {
		if text := strings.TrimSpace(v.Text()); text == "" || validDate(text) != "" {
			return text
		}
	}
	return normalizeTimestamp(v)
}

func autoReviewModel(timestamp string) string {
	if day := validDate(timestamp); day != "" {
		for _, release := range autoReviewModels {
			if day >= release[0] {
				return release[1]
			}
		}
	}
	return fallbackModel
}

func mergeTiers(a, b Tier) Tier {
	for _, tier := range []Tier{Standard, Ultrafast, Fast, Flex} {
		if a == tier || b == tier {
			return tier
		}
	}
	return NoTier
}

// ---------------------------------------------------------------- lines

type lineKind uint8

const (
	noUsage lineKind = iota
	sessionLine
	headlessLine
)

var typeValue = regexp.MustCompile(`"type"\s*:\s*"([^"\\]*)"`)

func has(line []byte, text string) bool { return bytes.Contains(line, []byte(text)) }

func kindOf(line []byte) lineKind {
	event := has(line, `"type":"event_msg"`)
	if has(line, `"type":"turn_context"`) ||
		event && (has(line, `"type":"token_count"`) || has(line, `"type":"thread_settings_applied"`)) ||
		has(line, `"type":"token_usage_record"`) || has(line, `"type":"compacted"`) {
		return sessionLine
	}
	compact := has(line, `"type":`)
	short := !event && compact && len(line) < 65536
	if event || has(line, "turn_context") || short && (has(line, "token_count") || has(line, "thread_settings_applied")) ||
		has(line, "token_usage_record") || has(line, "compacted") || !compact {
		var turn, message, counts bool
		for _, m := range typeValue.FindAllSubmatch(line, -1) {
			switch string(m[1]) {
			case "turn_context", "token_usage_record", "compacted":
				turn = true
			case "event_msg":
				message = true
			case "token_count", "thread_settings_applied":
				counts = true
			}
		}
		if turn || message && counts {
			return sessionLine
		}
	}
	return headlessKind(line)
}

func headlessKind(line []byte) lineKind {
	if has(line, `"usage":`) || has(line, `"input_tokens":`) || has(line, `"prompt_tokens":`) {
		return headlessLine
	}
	return noUsage
}

// ---------------------------------------------------------------- one rollout

// Event is one request's usage. Millis is meaningful when Dated.
type Event struct {
	Response string // the compaction's response id, "" for ordinary usage
	Millis   int64
	Dated    bool
	Model    string
	Usage    Usage
	Fallback bool
	Tier     Tier
}

func eventAt(timestamp string) Event {
	ms, ok := parseMillis(timestamp)
	return Event{Millis: ms, Dated: ok}
}

// Pending is a compaction's usage, waiting for its marker.
type Pending struct {
	Event  Event
	Thread *Usage
}

// When is an instant that may be unknown.
type When struct {
	Millis int64
	Known  bool
}

// CodexFile is everything one rollout yields, kept so a growing file is read from where it stopped.
type CodexFile struct {
	Mtime, Size, Offset int64
	Inode               uint64
	Events              []Event
	Session, Parent     string
	Started             When
	MetaRead            bool
	Totals              *Usage
	Model               string
	ModelFallback       bool
	Tier                Tier
	Compacted           map[string]bool
	Waiting             map[string]Pending
	Emitted             map[string]bool
	Latest              string
	Recorded            map[string]When
	fallbackTime        string
}

func newCodexFile() *CodexFile {
	return &CodexFile{Compacted: map[string]bool{}, Waiting: map[string]Pending{}, Emitted: map[string]bool{},
		Recorded: map[string]When{}}
}

// resolve is ccusage's resolve_codex_usage_model.
func (f *CodexFile) resolve(parsed, timestamp string, scratch bool) (string, bool) {
	model, isFallback := f.Model, f.ModelFallback
	if parsed != "" {
		model, isFallback = parsed, false
	}
	if model == "" {
		model, isFallback = fallbackModel, true
	}
	chosen, fallback := model, isFallback
	if chosen == autoReview {
		chosen, fallback = autoReviewModel(timestamp), true
	}
	if !scratch {
		f.Model, f.ModelFallback = model, isFallback
	}
	return chosen, fallback
}

func (f *CodexFile) feed(record py.Value) {
	payload := record.Get("payload")
	isObject := payload.Kind == py.Object
	switch record.Get("type").Text() {
	case "compacted":
		id := strings.TrimSpace(payload.Get("compaction_response_id").Text())
		if id == "" {
			return
		}
		f.Compacted[id] = true
		if pending, ok := f.Waiting[id]; ok {
			delete(f.Waiting, id)
			if !f.Emitted[id] {
				f.Emitted[id] = true
				f.Events = append(f.Events, pending.Event)
			}
		}
		return
	case "token_usage_record":
		id := strings.TrimSpace(payload.Get("response_id").Text())
		if id == "" || f.Emitted[id] {
			return
		}
		timestamp := sessionTimestamp(record.Get("timestamp"))
		if timestamp == "" {
			return
		}
		usage, ok := rawUsage(payload.Get("usage"))
		if !ok || usage == (Usage{}) {
			return
		}
		event := eventAt(timestamp)
		if _, known := f.Recorded[id]; !known {
			f.Recorded[id] = When{event.Millis, event.Dated}
		}
		parsed := modelOf(payload)
		// A request record never changes the surrounding turn's model.
		model, fallback := f.resolve(parsed, timestamp, true)
		event.Response, event.Model, event.Usage, event.Fallback, event.Tier = id, model, usage, fallback || parsed == "", f.Tier
		f.Latest = id
		if f.Compacted[id] {
			f.Emitted[id] = true
			f.Events = append(f.Events, event)
		} else if _, waiting := f.Waiting[id]; !waiting {
			pending := Pending{Event: event}
			if thread, ok := rawUsage(payload.Get("thread_token_usage")); ok {
				thread = thread.normalized()
				pending.Thread = &thread
			}
			f.Waiting[id] = pending
		}
		return
	case "turn_context":
		if model := modelOf(payload); model != "" {
			f.Model, f.ModelFallback = model, false
		}
		return
	case "event_msg":
	default:
		return
	}
	if !isObject {
		return
	}
	timestamp := sessionTimestamp(record.Get("timestamp"))
	if timestamp == "" {
		return
	}
	switch payload.Get("type").Text() {
	case "thread_settings_applied":
		if tier := payload.Get("thread_settings").Get("service_tier"); tier.IsStr() {
			f.Tier = tierNames[tier.Text()]
		}
		return
	case "token_count":
	default:
		return
	}
	info := payload.Get("info")
	total, hasTotal := rawUsage(info.Get("total_token_usage"))
	last, hasLast := rawUsage(info.Get("last_token_usage"))
	advanced := !hasTotal || f.Totals == nil || *f.Totals != total
	var delta Usage
	switch {
	case hasLast && advanced:
		delta = last.normalized()
	case hasTotal:
		delta = total.since(f.Totals)
	default:
		return
	}
	if hasTotal {
		f.Totals = &total
	}
	if !delta.hasTokens() {
		return
	}
	if pending, ok := f.Waiting[f.Latest]; ok && advanced && f.Latest != "" {
		if pending.Event.Usage == delta || pending.Thread != nil && hasTotal && *pending.Thread == total.normalized() {
			delete(f.Waiting, f.Latest)
			f.Emitted[f.Latest] = true
		}
	}
	parsed := modelOf(payload)
	if parsed == "" {
		parsed = modelOf(info)
	}
	event := eventAt(timestamp)
	event.Model, event.Fallback = f.resolve(parsed, timestamp, false)
	event.Usage, event.Tier = delta, f.Tier
	f.Events = append(f.Events, event)
}

// feedHeadless reads a `codex exec --json` line, which carries its usage directly.
func (f *CodexFile) feedHeadless(record py.Value) {
	if record.Kind != py.Object {
		return
	}
	var holders []py.Value
	for _, holder := range []py.Value{record, record.Get("data"), record.Get("result"), record.Get("response")} {
		if holder.Kind == py.Object {
			holders = append(holders, holder)
		}
	}
	var usage Usage
	found := false
	for _, holder := range holders {
		if usage, found = rawUsage(holder.Get("usage")); found {
			break
		}
	}
	if usage = usage.normalized(); !found || usage == (Usage{}) {
		return
	}
	parsed := ""
	for _, holder := range holders {
		if parsed = modelOf(holder); parsed != "" {
			break
		}
	}
	first := func(convert func(py.Value) string) string {
		for _, holder := range holders {
			for _, name := range []string{"timestamp", "created_at", "createdAt"} {
				if text := convert(holder.Get(name)); text != "" {
					return text
				}
			}
		}
		return f.fallbackTime
	}
	event := eventAt(first(normalizeTimestamp))
	event.Model, event.Fallback = f.resolve(parsed, first(rawOrNormalized), false)
	event.Usage = usage
	f.Events = append(f.Events, event)
}

func (f *CodexFile) readMeta(line []byte) {
	f.MetaRead = true
	value, err := py.ParseOnly(line, codexFields)
	if err != nil || value.Kind != py.Object {
		return
	}
	f.Started.Millis, f.Started.Known = parseMillis(normalizeTimestamp(value.Get("timestamp")))
	if value.Get("type").Text() != "session_meta" {
		return
	}
	payload := value.Get("payload")
	f.Session = payload.Get("id").Text()
	parent := payload.Get("forked_from_id")
	if !parent.IsStr() {
		parent = payload.Get("source").Get("subagent").Get("thread_spawn").Get("parent_thread_id")
	}
	f.Parent = parent.Text()
}

// codexFields is every field read from a rollout.
var codexFields = func() map[string]bool {
	fields := map[string]bool{}
	for _, name := range strings.Fields(`type timestamp payload compaction_response_id response_id usage
		thread_token_usage info total_token_usage last_token_usage model model_name metadata thread_settings
		service_tier data result response created_at createdAt id forked_from_id source subagent thread_spawn
		parent_thread_id input_tokens prompt_tokens input output_tokens completion_tokens output
		reasoning_output_tokens reasoning_tokens cached_input_tokens cache_read_input_tokens cached_tokens
		cache_write_input_tokens cache_creation_input_tokens total_tokens`) {
		fields[name] = true
	}
	return fields
}()

func (f *CodexFile) line(line []byte) {
	line = bytes.TrimSuffix(line, []byte("\r"))
	if len(line) == 0 {
		return
	}
	kind := kindOf(line)
	if kind == noUsage {
		return
	}
	record, err := py.ParseOnly(line, codexFields)
	if err != nil {
		return
	}
	if kind == headlessLine {
		f.feedHeadless(record)
	} else if record.Kind == py.Object {
		f.feed(record)
	}
}

// ---------------------------------------------------------------- reading

// openRollout gives the rollout's text, decompressed as it is read, and the file it came from.
func openRollout(path string) (io.Reader, func(), string, error) {
	file, err := os.Open(path)
	if os.IsNotExist(err) { // Codex may compress or restore a rollout between listing and reading
		if other := plainPath(path); other != path {
			path = other
		} else {
			path += ".zst"
		}
		file, err = os.Open(path)
	}
	if err != nil {
		return nil, nil, path, err
	}
	if !strings.HasSuffix(path, ".jsonl.zst") {
		return file, func() { file.Close() }, path, nil
	}
	decoder, err := zstd.NewReader(file, zstd.WithDecoderConcurrency(1), zstd.WithDecoderLowmem(true))
	if err != nil {
		file.Close()
		return nil, nil, path, err
	}
	return decoder, func() { decoder.Close(); file.Close() }, path, nil
}

func mtimeText(path string) string {
	info, err := os.Stat(path)
	if err != nil {
		return formatMillis(0)
	}
	// int(st_mtime * 1000), and st_mtime is a float of seconds.
	at := info.ModTime()
	return formatMillis(int64((float64(at.Unix()) + float64(1e-9*float64(at.Nanosecond()))) * 1000))
}

func (r *Reader) readCodex(path string) *CodexFile {
	info, err := os.Stat(path)
	if err != nil {
		delete(r.Codex, path)
		return nil
	}
	state, mtime := r.Codex[path], info.ModTime().UnixNano()
	if strings.HasSuffix(path, ".zst") {
		if state != nil && state.Mtime == mtime && state.Size == info.Size() {
			return state
		}
		source, done, actual, err := openRollout(path)
		if err != nil {
			return state
		}
		defer done()
		fresh := newCodexFile()
		fresh.Mtime, fresh.Size, fresh.fallbackTime = mtime, info.Size(), mtimeText(actual)
		err = readLines(source, func(line []byte, _ bool) bool {
			if !fresh.MetaRead {
				fresh.readMeta(line)
			}
			fresh.line(line)
			return true
		})
		if err != nil { // a damaged archive counts nothing new
			return state
		}
		r.Codex[path] = fresh
		return fresh
	}
	if state == nil || state.Inode != inode(info) || info.Size() < state.Offset {
		state = newCodexFile()
		state.Inode = inode(info)
		r.Codex[path] = state
	}
	state.fallbackTime = mtimeText(path)
	state.Mtime, state.Size = mtime, info.Size()
	if info.Size() > state.Offset {
		_ = eachLine(path, state.Offset, info.Size(), func(line []byte, after int64) bool {
			if !state.MetaRead {
				state.readMeta(line)
			}
			state.line(line)
			state.Offset = after
			return true
		})
	}
	return state
}

// Burst is where a file's dense replayed burst starts, for one size and time of the file.
type Burst struct {
	Size, Mtime int64
	Start       When
}

// detectBurst is ccusage's detect_rewritten_burst.
type burstFinder struct {
	first, started When
	found          When
}

func (b *burstFinder) line(line []byte) bool {
	line = bytes.TrimSuffix(line, []byte("\r"))
	if len(line) == 0 {
		return true
	}
	if has(line, "session_meta") {
		if value, err := py.ParseOnly(line, codexFields); err == nil && value.Get("type").Text() == "session_meta" {
			if !b.started.Known {
				b.started.Millis, b.started.Known = parseMillis(sessionTimestamp(value.Get("timestamp")))
			}
			return true
		}
	}
	if kindOf(line) != sessionLine {
		return true
	}
	value, err := py.ParseOnly(line, codexFields)
	if err != nil || value.Get("type").Text() != "event_msg" {
		return true
	}
	payload := value.Get("payload")
	info := payload.Get("info")
	if payload.Get("type").Text() != "token_count" || info.Kind != py.Object {
		return true
	}
	timestamp := sessionTimestamp(value.Get("timestamp"))
	if timestamp == "" {
		return true
	}
	usage, ok := rawUsage(info.Get("last_token_usage"))
	if !ok {
		usage, ok = rawUsage(info.Get("total_token_usage"))
	}
	if !ok || !usage.normalized().hasTokens() {
		return true
	}
	ms, ok := parseMillis(timestamp)
	if !ok {
		return true
	}
	if !b.first.Known {
		b.first = When{ms, true}
		return true
	}
	gap := ms - b.first.Millis
	away := b.first.Millis - b.started.Millis
	if gap >= 0 && gap <= burstPauseMs && (!b.started.Known || max(away, -away) <= burstPauseMs) {
		b.found = b.first
	}
	return false
}

func (r *Reader) burst(path string) When {
	var size, mtime int64 = -1, -1
	if state := r.Codex[path]; state != nil {
		size, mtime = state.Size, state.Mtime
	}
	if known, ok := r.Bursts[path]; ok && known.Size == size && known.Mtime == mtime {
		return known.Start
	}
	var finder burstFinder
	visit := func(line []byte, _ bool) bool { return finder.line(line) }
	if source, done, _, err := openRollout(path); err == nil {
		if readLines(source, visit) != nil {
			finder.found = When{}
		}
		done()
	}
	r.Bursts[path] = Burst{size, mtime, finder.found}
	return finder.found
}

// ---------------------------------------------------------------- across files

func (r *Reader) codexEvents() []Event {
	paths := codexLogs()
	files := make(map[string]*CodexFile, len(paths))
	bySession := map[string][]string{}
	for _, path := range paths {
		files[path] = r.readCodex(path)
	}
	for path := range r.Codex {
		if _, ok := files[path]; !ok {
			delete(r.Codex, path)
			delete(r.Bursts, path)
		}
	}
	for _, path := range paths {
		if f := files[path]; f != nil && f.Session != "" {
			bySession[f.Session] = append(bySession[f.Session], path)
		}
	}
	type key struct {
		response string
		ms       int64
		model    string
		usage    Usage
	}
	var counted, compactions []Event
	type place struct {
		compaction bool
		at         int
	}
	seen := map[key]place{}
	for _, path := range paths {
		f := files[path]
		if f == nil {
			continue
		}
		for _, event := range r.ownEvents(path, f, files, bySession) {
			if !event.Dated {
				continue
			}
			k := key{response: event.Response}
			if event.Response == "" {
				k = key{"", event.Millis, event.Model, event.Usage}
			}
			// The same event in two files counts once, from the first; its tier is what every
			// copy said together.
			if p, ok := seen[k]; ok {
				list := counted
				if p.compaction {
					list = compactions
				}
				list[p.at].Tier = mergeTiers(list[p.at].Tier, event.Tier)
				continue
			}
			if event.Response != "" {
				seen[k] = place{true, len(compactions)}
				compactions = append(compactions, event)
			} else {
				seen[k] = place{false, len(counted)}
				counted = append(counted, event)
			}
		}
	}
	return append(counted, compactions...)
}

// ownEvents is a rollout's usage without the history it replays from its parent.
func (r *Reader) ownEvents(path string, f *CodexFile, files map[string]*CodexFile, bySession map[string][]string) []Event {
	if f.Parent == "" {
		return f.Events
	}
	var parent *CodexFile
	for _, candidate := range bySession[f.Parent] {
		if candidate != path {
			parent = files[candidate]
			break
		}
	}
	var prefix []Usage
	if parent != nil {
		for _, e := range parent.Events {
			if e.Response != "" {
				continue
			}
			if f.Started.Known && e.Dated && e.Millis > f.Started.Millis {
				break
			}
			prefix = append(prefix, e.Usage)
		}
	}
	const (
		match = iota
		burst
		done
	)
	var kept []Event
	mode, index, previous := match, 0, int64(0)
	for _, event := range f.Events {
		if event.Response != "" {
			if parent != nil && parent.Compacted[event.Response] {
				if at, ok := parent.Recorded[event.Response]; ok &&
					(!f.Started.Known || !at.Known || at.Millis <= f.Started.Millis) {
					continue // the parent's compaction, copied with the history
				}
			}
			kept = append(kept, event)
			continue
		}
		skipped := false
		if mode == match {
			if index < len(prefix) && prefix[index] == event.Usage {
				index++
				skipped = true
			} else {
				mode = done
				if index == 0 {
					if start := r.burst(path); start.Known {
						mode, previous = burst, start.Millis
					}
				}
			}
		}
		if mode == burst && !skipped {
			if gap := event.Millis - previous; event.Dated && gap >= 0 && gap <= burstPauseMs {
				previous = event.Millis
				skipped = true
			} else {
				mode = done
			}
		}
		if !skipped {
			kept = append(kept, event)
		}
	}
	return kept
}

// ---------------------------------------------------------------- pricing

// configTier is the tier unclassified usage is priced at: Codex config.toml's service_tier.
func configTier() Tier {
	var tiers []Tier
	for _, home := range CodexHomes() {
		var config map[string]any
		if _, err := toml.DecodeFile(home+"/config.toml", &config); err != nil {
			continue
		}
		var tier any
		if name, ok := config["profile"].(string); ok {
			if profiles, ok := config["profiles"].(map[string]any); ok {
				if selected, ok := profiles[name].(map[string]any); ok {
					tier = selected["service_tier"]
				}
			}
		}
		if tier == nil {
			tier = config["service_tier"]
		}
		if name, ok := tier.(string); ok && name != "ultrafast" {
			if known := tierNames[name]; known != NoTier {
				tiers = append(tiers, known)
			}
		}
	}
	for _, tier := range []Tier{Fast, Flex} {
		if slices.Contains(tiers, tier) {
			return tier
		}
	}
	return Standard
}

type cell struct {
	when, model                string
	tokens                     tieredBucket
	reasoning, total, requests int64
	fallback                   bool
}

type cells struct {
	index map[[2]string]*cell
	order []*cell
}

func (c *cells) add(when string, e *Event, long bool) {
	key := [2]string{when, e.Model}
	found := c.index[key]
	if found == nil {
		found = &cell{when: when, model: e.Model}
		c.index[key] = found
		c.order = append(c.order, found)
	}
	found.tokens.add(e.Usage, long, e.Tier)
	found.reasoning += e.Usage[4]
	found.total += e.Usage[5]
	found.requests++
	found.fallback = found.fallback || e.Fallback
}

func (c *cell) cost(prices *Prices, tier Tier) float64 {
	rate := prices.Rate(c.model)
	if rate == nil {
		return 0
	}
	return codexCost(&c.tokens, rate, tier)
}

// EventCost prices one event by the daily report's rules.
func (r *Reader) EventCost(e Event) float64 {
	rate := r.Prices.Rate(e.Model)
	if rate == nil {
		return 0
	}
	var b tieredBucket
	usage := e.Usage.normalized()
	b.add(usage, usage[0] > rate.SplitThreshold, e.Tier)
	return codexCost(&b, rate, configTier())
}
