package usage

import (
	"bytes"
	"os"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/jask-aran/SubBench/client/py"
)

// Entry is one Claude request, with what de-duplication needs. Fields are exported for the
// reader cache.
type Entry struct {
	Model     string // as reported, "-fast" appended for fast requests; "" for <synthetic>
	Tokens    Tokens
	Cost      float64
	Millis    int64
	Message   string // message id, "" when the log has none
	Request   string
	Session   string
	Sidechain bool
	HasSpeed  bool
}

func (e *Entry) total() int64 {
	return e.Tokens.Input + e.Tokens.Output + e.Tokens.Write5m + e.Tokens.Write1h + e.Tokens.Read
}

var notNull = map[string]bool{"id": true, "cwd": true, "model": true, "speed": true, "costUSD": true, "version": true,
	"sessionId": true, "requestId": true, "isApiErrorMessage": true, "cache_read_input_tokens": true,
	"cache_creation_input_tokens": true}

// badNull reports a null in a field ccusage requires. A direct item of a usage.iterations
// list may have a null model.
func badNull(v py.Value, iterations [2]py.Value, allowModel bool) bool {
	switch v.Kind {
	case py.Object:
		for i, name := range v.Names() {
			child := v.Items[i]
			if child.Kind == py.Null {
				if notNull[name] && !(allowModel && name == "model") {
					return true
				}
			} else if badNull(child, iterations, false) {
				return true
			}
		}
	case py.List:
		inside := false
		for _, list := range iterations {
			inside = inside || len(list.Items) > 0 && len(v.Items) > 0 && &list.Items[0] == &v.Items[0]
		}
		for _, child := range v.Items {
			if badNull(child, iterations, inside) {
				return true
			}
		}
	}
	return false
}

type claudeUsage struct {
	input, output, creation, read, five, hour int64
	split                                     bool
	speed                                     string
}

func count(v py.Value) (int64, bool) {
	n, ok := v.Integer()
	return n, ok && n >= 0
}

func countOr0(v py.Value) (int64, bool) {
	if v.Kind == py.Absent {
		return 0, true
	}
	return count(v)
}

func readUsage(v py.Value) (u claudeUsage, ok bool) {
	if v.Kind != py.Object {
		return u, false
	}
	var a, b, c, d bool
	u.input, a = count(v.Get("input_tokens"))
	u.output, b = count(v.Get("output_tokens"))
	u.creation, c = countOr0(v.Get("cache_creation_input_tokens"))
	u.read, d = countOr0(v.Get("cache_read_input_tokens"))
	if !a || !b || !c || !d {
		return u, false
	}
	if speed := v.Get("speed"); !speed.None() {
		u.speed = speed.Text()
		if u.speed != "standard" && u.speed != "fast" {
			return u, false
		}
	}
	if split := v.Get("cache_creation"); !split.None() {
		if split.Kind != py.Object {
			return u, false
		}
		u.five, a = countOr0(split.Get("ephemeral_5m_input_tokens"))
		u.hour, b = countOr0(split.Get("ephemeral_1h_input_tokens"))
		if !a || !b {
			return u, false
		}
		u.split = true
	}
	return u, true
}

func (u claudeUsage) tokens() Tokens {
	if u.split {
		return Tokens{Input: u.input, Write5m: u.five, Write1h: u.hour, Read: u.read, Output: u.output}
	}
	return Tokens{Input: u.input, Write5m: u.creation, Read: u.read, Output: u.output}
}

type claudeLine struct {
	when                              string
	usage                             claudeUsage
	cost                              py.Value
	sidechain                         bool
	model, id, session, request, vers py.Value
}

func readHolder(holder, session, version py.Value) (l claudeLine, ok bool) {
	message := holder.Get("message")
	if !holder.Get("timestamp").IsStr() || message.Kind != py.Object {
		return l, false
	}
	l.usage, ok = readUsage(message.Get("usage"))
	if !ok {
		return l, false
	}
	l.model, l.id, l.session, l.request, l.vers =
		message.Get("model"), message.Get("id"), session, holder.Get("requestId"), version
	for _, v := range []py.Value{l.model, l.id, l.session, l.request, l.vers} {
		if !v.None() && !v.IsStr() {
			return l, false
		}
	}
	l.cost = holder.Get("costUSD")
	if !l.cost.None() && !l.cost.IsNum() {
		return l, false
	}
	side := holder.Get("isSidechain")
	if !side.None() && side.Kind != py.Bool {
		return l, false
	}
	l.sidechain = side.True()
	l.when = holder.Get("timestamp").Text()
	return l, true
}

var semver = regexp.MustCompile(`^\d+\.\d+\.\d`)

func parseMillis(text string) (int64, bool) {
	if text = strings.TrimSpace(text); text == "" {
		return 0, false
	}
	moment, _, ok := py.FromISO(text)
	if !ok {
		return 0, false
	}
	return py.Millis(moment), true
}

var (
	usageMark   = []byte(`"usage":{`)
	nullMark    = []byte("null")
	advisorMark = []byte(`"advisor_message"`)
)

// claudeEntries is the requests one log line records: a reply, and any advisor calls in it.
func claudeEntries(out []Entry, line []byte, prices *Prices, pathSession string) []Entry {
	record, err := py.Parse(line)
	if err != nil {
		return out
	}
	if bytes.Contains(line, nullMark) {
		iterations := [2]py.Value{
			record.Get("message").Get("usage").Get("iterations"),
			record.Get("data").Get("message").Get("message").Get("usage").Get("iterations"),
		}
		if badNull(record, iterations, false) {
			return out
		}
	}
	l, ok := readHolder(record, record.Get("sessionId"), record.Get("version"))
	if !ok {
		data := record.Get("data")
		if data.Get("message").Kind != py.Object {
			return out
		}
		if l, ok = readHolder(data.Get("message"), record.Get("sessionId"), py.Value{}); !ok {
			return out
		}
	}
	millis, ok := parseMillis(l.when)
	if !ok || l.vers.IsStr() && !semver.MatchString(l.vers.Text()) {
		return out
	}
	for _, v := range []py.Value{l.session, l.request, l.id, l.model} {
		if v.IsStr() && v.Text() == "" {
			return out
		}
	}
	model, tokens, fast := l.model.Text(), l.usage.tokens(), l.usage.speed == "fast"
	real := model != "" && model != "<synthetic>" // Claude Code writes <synthetic> replies itself, for nothing
	e := Entry{Tokens: tokens, Millis: millis, Message: l.id.Text(), Request: l.request.Text(),
		Session: l.session.Text(), Sidechain: l.sidechain, HasSpeed: l.usage.speed != ""}
	if l.cost.IsNum() {
		e.Cost = l.cost.Num()
	} else if real {
		e.Cost = prices.cost(model, tokens, fast)
	}
	if real {
		e.Model = model
		if fast {
			e.Model += "-fast"
		}
	}
	if e.Session == "" {
		e.Session = pathSession
	}
	out = append(out, e)
	if !bytes.Contains(line, advisorMark) {
		return out
	}
	type call struct {
		model string
		usage claudeUsage
	}
	var advisors []call
	iterations := record.Get("message").Get("usage").Get("iterations")
	if iterations.Kind != py.List {
		return out
	}
	for _, item := range iterations.Items {
		inner, ok := readUsage(item)
		m := item.Get("model")
		if !item.Get("type").IsStr() || !ok || !m.None() && !m.IsStr() {
			return out
		}
		if item.Get("type").Text() == "advisor_message" && m.Text() != "" {
			advisors = append(advisors, call{m.Text(), inner})
		}
	}
	for i, a := range advisors {
		advisor := e
		advisor.Model, advisor.Tokens, advisor.HasSpeed = a.model, a.usage.tokens(), a.usage.speed != ""
		advisor.Cost = prices.cost(a.model, advisor.Tokens, a.usage.speed == "fast")
		if e.Message != "" {
			advisor.Message = e.Message + ":advisor:" + strconv.Itoa(i)
		}
		out = append(out, advisor)
	}
	return out
}

func pathSession(path string) string {
	parts := strings.Split(path, "/")
	for i, part := range parts {
		if part == "projects" {
			parts = parts[i+1:]
			break
		}
	}
	n := len(parts)
	stem, isLog := strings.CutSuffix(parts[n-1], ".jsonl")
	switch {
	case n == 2 && isLog && stem != "":
		return stem
	case n >= 4 && parts[n-2] == "subagents":
		return parts[n-3]
	case n >= 2:
		return parts[n-2]
	}
	return "unknown"
}

// ClaudeFile is what one log has yielded, and how far it was read.
type ClaudeFile struct {
	Inode   uint64
	Offset  int64
	Entries []Entry
}

func inode(info os.FileInfo) uint64 {
	if stat, ok := info.Sys().(*syscall.Stat_t); ok {
		return uint64(stat.Ino)
	}
	return 0
}

func (r *Reader) readClaude(path string) *ClaudeFile {
	info, err := os.Stat(path)
	if err != nil {
		delete(r.Claude, path)
		return nil
	}
	state := r.Claude[path]
	if state == nil || state.Inode != inode(info) || info.Size() < state.Offset {
		state = &ClaudeFile{Inode: inode(info)}
		r.Claude[path] = state
	}
	if info.Size() > state.Offset {
		session := pathSession(path)
		_ = eachLine(path, state.Offset, info.Size(), func(line []byte, after int64) bool {
			// A line that cannot carry usage (a prompt, a reply, tool output) is never decoded.
			if bytes.Contains(line, usageMark) {
				state.Entries = claudeEntries(state.Entries, line, r.Prices, session)
			}
			state.Offset = after
			return true
		})
	}
	return state
}

// ---------------------------------------------------------------- de-duplication

type route uint8

const (
	exact route = iota
	exactSession
	exactInstant
	replay
	replayEntry
)

type dedupeKey struct {
	route         route
	message, rest string
	millis        int64
}

type sighting struct {
	position int
	alias    string // the session it is also known under
}

// dedupe is ccusage's push_deduped_daily_entry, with its keys spelled out.
type dedupe struct {
	kept  []*Entry
	index map[dedupeKey][]sighting
}

func native(message string) bool {
	return strings.HasPrefix(message, "msg_") || strings.HasPrefix(message, "resp_")
}

func exactKey(e *Entry) dedupeKey {
	switch {
	case e.Request != "":
		return dedupeKey{exact, e.Message, e.Request, 0}
	case native(e.Message):
		return dedupeKey{exactSession, e.Message, e.Session, 0}
	}
	return dedupeKey{exactInstant, e.Message, e.Session, e.Millis}
}

func (d *dedupe) push(key dedupeKey, s sighting, fresh bool) {
	if !fresh {
		for _, known := range d.index[key] {
			if known == s {
				return
			}
		}
	}
	d.index[key] = append(d.index[key], s)
}

func better(candidate, existing *Entry) bool {
	if candidate.Sidechain != existing.Sidechain {
		return existing.Sidechain
	}
	if a, b := candidate.total(), existing.total(); a != b {
		return a > b
	}
	if candidate.Cost != existing.Cost {
		return candidate.Cost > existing.Cost
	}
	return candidate.HasSpeed && !existing.HasSpeed
}

func (d *dedupe) find(e *Entry) int {
	for _, s := range d.index[exactKey(e)] {
		k := d.kept[s.position]
		if k.Message == e.Message && k.Request == e.Request && (e.Request != "" ||
			k.Session == e.Session && (native(e.Message) || k.Millis == e.Millis)) {
			return s.position
		}
	}
	way := replayEntry
	if e.Sidechain {
		way = replay
	}
	for _, s := range d.index[dedupeKey{way, e.Message, e.Session, 0}] {
		k, session := d.kept[s.position], s.alias
		if session == "" {
			session = k.Session
		}
		if k.Message == e.Message && session == e.Session && (e.Sidechain || k.Sidechain) {
			return s.position
		}
	}
	return -1
}

func (d *dedupe) add(e *Entry) {
	if e.Message == "" {
		d.kept = append(d.kept, e)
		return
	}
	at := d.find(e)
	if at < 0 {
		at = len(d.kept)
		d.kept = append(d.kept, e)
		d.push(exactKey(e), sighting{at, ""}, true)
		d.push(dedupeKey{replay, e.Message, e.Session, 0}, sighting{at, ""}, true)
		if e.Sidechain {
			d.push(dedupeKey{replayEntry, e.Message, e.Session, 0}, sighting{at, ""}, true)
		}
		return
	}
	k := d.kept[at]
	if k.Session != e.Session {
		for _, session := range []string{e.Session, k.Session} {
			for _, way := range []route{replay, replayEntry} {
				d.push(dedupeKey{way, e.Message, session, 0}, sighting{at, session}, false)
			}
		}
	}
	if !better(e, k) {
		return
	}
	d.kept[at] = e
	if exactKey(k) != exactKey(e) {
		d.push(exactKey(e), sighting{at, ""}, false)
	}
	if k.Session != e.Session || k.Sidechain != e.Sidechain {
		d.push(dedupeKey{replay, e.Message, e.Session, 0}, sighting{at, ""}, false)
		if e.Sidechain {
			d.push(dedupeKey{replayEntry, e.Message, e.Session, 0}, sighting{at, ""}, false)
		}
	}
}

func (r *Reader) claudeEntries() []*Entry {
	paths := claudeLogs()
	present := make(map[string]bool, len(paths))
	for _, path := range paths {
		present[path] = true
	}
	for path := range r.Claude {
		if !present[path] {
			delete(r.Claude, path)
		}
	}
	d := dedupe{index: map[dedupeKey][]sighting{}}
	for _, path := range paths {
		if state := r.readClaude(path); state != nil {
			for i := range state.Entries {
				d.add(&state.Entries[i])
			}
		}
	}
	return d.kept
}

// ---------------------------------------------------------------- dates

// calendar turns instants into local days and UTC hours, remembering the last answer:
// neighbouring requests nearly always share both.
type calendar struct {
	hour          int64
	day, hourText string
}

func (c *calendar) at(millis int64) (day, hour string) {
	// Offsets move by quarter hours at the finest, so a quarter has one day and one hour.
	if quarter := floorDiv(millis, 900_000); quarter != c.hour || c.day == "" {
		moment := time.UnixMilli(millis)
		c.hour = quarter
		c.day = moment.Local().Format("2006-01-02")
		c.hourText = moment.UTC().Format("2006-01-02T15:00:00+00:00")
	}
	return c.day, c.hourText
}

func floorDiv(a, b int64) int64 {
	q := a / b
	if a%b < 0 {
		q--
	}
	return q
}
