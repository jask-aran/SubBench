package py

import (
	"bytes"
	"errors"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

// Kind is the Python type json.loads gives a value.
type Kind uint8

const (
	Absent Kind = iota // no such key
	Null
	Bool
	Int
	Float
	Str
	List
	Object
)

// Value is a parsed JSON value. Text points into the parsed bytes, so a log line that is
// mostly message content costs no copies of it.
type Value struct {
	Kind    Kind
	escaped bool
	raw     []byte // a number's or a string's text; for a bool, non-nil when true
	Items   []Value
	names   []string
}

var errJSON = errors.New("invalid JSON")

// Parse is json.loads over UTF-8 bytes.
func Parse(data []byte) (Value, error) {
	if !utf8.Valid(data) {
		return Value{}, errJSON
	}
	return parse(parser{data: data})
}

// ParseOnly is Parse, keeping only the members named in keep, at any depth, and no list
// items. The rest is still checked. A log line can hold megabytes beside the few fields read.
func ParseOnly(data []byte, keep map[string]bool) (Value, error) {
	if !utf8.Valid(data) {
		return Value{}, errJSON
	}
	return parse(parser{data: data, keep: keep})
}

func parse(p parser) (Value, error) {
	p.space()
	v, err := p.value(0)
	if err != nil {
		return Value{}, err
	}
	p.space()
	if p.at != len(p.data) {
		return Value{}, errJSON
	}
	return v, nil
}

type parser struct {
	data []byte
	at   int
	keep map[string]bool // nil keeps everything
	skip int             // above zero inside a value that is not kept
}

func (p *parser) space() {
	for p.at < len(p.data) {
		switch p.data[p.at] {
		case ' ', '\t', '\n', '\r':
			p.at++
		default:
			return
		}
	}
}

func (p *parser) value(depth int) (Value, error) {
	if p.at >= len(p.data) || depth > 900 {
		return Value{}, errJSON
	}
	switch c := p.data[p.at]; {
	case c == '"':
		raw, escaped, err := p.text()
		return Value{Kind: Str, raw: raw, escaped: escaped}, err
	case c == '{':
		p.at++
		v := Value{Kind: Object}
		p.space()
		if p.at < len(p.data) && p.data[p.at] == '}' {
			p.at++
			return v, nil
		}
		for {
			p.space()
			if p.at >= len(p.data) || p.data[p.at] != '"' {
				return Value{}, errJSON
			}
			raw, escaped, err := p.text()
			if err != nil {
				return Value{}, err
			}
			kept := p.skip == 0 && (p.keep == nil || escaped || p.keep[string(raw)])
			p.space()
			if p.at >= len(p.data) || p.data[p.at] != ':' {
				return Value{}, errJSON
			}
			p.at++
			p.space()
			if !kept {
				p.skip++
			}
			item, err := p.value(depth + 1)
			if err != nil {
				return Value{}, err
			}
			if kept {
				v.member(raw, escaped, item)
			} else {
				p.skip--
			}
			p.space()
			if p.at >= len(p.data) {
				return Value{}, errJSON
			}
			p.at++
			if p.data[p.at-1] == '}' {
				return v, nil
			}
			if p.data[p.at-1] != ',' {
				return Value{}, errJSON
			}
		}
	case c == '[':
		p.at++
		v := Value{Kind: List}
		p.space()
		if p.at < len(p.data) && p.data[p.at] == ']' {
			p.at++
			return v, nil
		}
		for {
			p.space()
			if p.keep != nil {
				p.skip++
			}
			item, err := p.value(depth + 1)
			if err != nil {
				return Value{}, err
			}
			if p.keep != nil {
				p.skip--
			} else {
				v.Items = append(v.Items, item)
			}
			p.space()
			if p.at >= len(p.data) {
				return Value{}, errJSON
			}
			p.at++
			if p.data[p.at-1] == ']' {
				return v, nil
			}
			if p.data[p.at-1] != ',' {
				return Value{}, errJSON
			}
		}
	case c == '-' || c >= '0' && c <= '9':
		return p.number()
	}
	for _, word := range []struct {
		text string
		v    Value
	}{{"null", Value{Kind: Null}}, {"true", Value{Kind: Bool, raw: []byte{1}}}, {"false", Value{Kind: Bool}},
		{"NaN", Value{Kind: Float, raw: []byte("nan")}}, {"Infinity", Value{Kind: Float, raw: []byte("inf")}}} {
		if bytes.HasPrefix(p.data[p.at:], []byte(word.text)) {
			p.at += len(word.text)
			return word.v, nil
		}
	}
	return Value{}, errJSON
}

// member adds one key. A repeated key keeps its place and takes the last value.
func (v *Value) member(raw []byte, escaped bool, item Value) {
	if escaped {
		raw = []byte(decode(raw, true))
	}
	for i := range v.names {
		if v.names[i] == string(raw) {
			v.Items[i] = item
			return
		}
	}
	v.names = append(v.names, string(raw))
	v.Items = append(v.Items, item)
}

func (p *parser) digits() int {
	from := p.at
	for p.at < len(p.data) && p.data[p.at] >= '0' && p.data[p.at] <= '9' {
		p.at++
	}
	return p.at - from
}

func (p *parser) number() (Value, error) {
	from := p.at
	if p.data[p.at] == '-' {
		p.at++
		if bytes.HasPrefix(p.data[p.at:], []byte("Infinity")) {
			p.at += len("Infinity")
			return Value{Kind: Float, raw: []byte("-inf")}, nil
		}
	}
	if p.at < len(p.data) && p.data[p.at] == '0' {
		p.at++
	} else if p.digits() == 0 {
		return Value{}, errJSON
	}
	kind := Int
	if p.at+1 < len(p.data) && p.data[p.at] == '.' && p.data[p.at+1] >= '0' && p.data[p.at+1] <= '9' {
		p.at++
		p.digits()
		kind = Float
	}
	if p.at < len(p.data) && (p.data[p.at] == 'e' || p.data[p.at] == 'E') {
		mark := p.at
		p.at++
		if p.at < len(p.data) && (p.data[p.at] == '+' || p.data[p.at] == '-') {
			p.at++
		}
		if p.digits() == 0 {
			p.at = mark
		} else {
			kind = Float
		}
	}
	return Value{Kind: kind, raw: p.data[from:p.at]}, nil
}

func (p *parser) text() ([]byte, bool, error) {
	p.at++
	from, escaped := p.at, false
	for p.at < len(p.data) {
		switch c := p.data[p.at]; {
		case c == '"':
			p.at++
			return p.data[from : p.at-1], escaped, nil
		case c == '\\':
			escaped = true
			if p.at+1 >= len(p.data) {
				return nil, false, errJSON
			}
			switch p.data[p.at+1] {
			case '"', '\\', '/', 'b', 'f', 'n', 'r', 't':
				p.at += 2
			case 'u':
				if p.at+6 > len(p.data) {
					return nil, false, errJSON
				}
				for _, h := range p.data[p.at+2 : p.at+6] {
					if !(h >= '0' && h <= '9' || h >= 'a' && h <= 'f' || h >= 'A' && h <= 'F') {
						return nil, false, errJSON
					}
				}
				p.at += 6
			default:
				return nil, false, errJSON
			}
		case c < 0x20:
			return nil, false, errJSON
		default:
			p.at++
		}
	}
	return nil, false, errJSON
}

func decode(raw []byte, escaped bool) string {
	if !escaped {
		return string(raw)
	}
	var b strings.Builder
	for i := 0; i < len(raw); i++ {
		if raw[i] != '\\' {
			b.WriteByte(raw[i])
			continue
		}
		i++
		switch raw[i] {
		case 'b':
			b.WriteByte('\b')
		case 'f':
			b.WriteByte('\f')
		case 'n':
			b.WriteByte('\n')
		case 'r':
			b.WriteByte('\r')
		case 't':
			b.WriteByte('\t')
		case 'u':
			u, _ := strconv.ParseUint(string(raw[i+1:i+5]), 16, 32)
			i += 4
			r := rune(u)
			if utf16.IsSurrogate(r) && i+6 < len(raw)+0 && raw[i+1] == '\\' && raw[i+2] == 'u' {
				low, _ := strconv.ParseUint(string(raw[i+3:i+7]), 16, 32)
				if pair := utf16.DecodeRune(r, rune(low)); pair != utf8.RuneError {
					r = pair
					i += 6
				}
			}
			b.WriteRune(r)
		default:
			b.WriteByte(raw[i])
		}
	}
	return b.String()
}

// Get is value.get(name): Absent when there is no such key or this is not an object.
func (v Value) Get(name string) Value {
	if v.Kind == Object {
		for i := range v.names {
			if v.names[i] == name {
				return v.Items[i]
			}
		}
	}
	return Value{}
}

// First is the value of the first name present, as nested dict.get defaults give it.
func (v Value) First(names ...string) Value {
	for _, name := range names {
		if found := v.Get(name); found.Kind != Absent {
			return found
		}
	}
	return Value{}
}

func (v Value) Names() []string { return v.names }

// None reports a missing key or a null.
func (v Value) None() bool { return v.Kind == Absent || v.Kind == Null }

func (v Value) IsStr() bool { return v.Kind == Str }

func (v Value) True() bool { return v.Kind == Bool && v.raw != nil }

// Text is the string's own copy of its text; "" for any other kind.
func (v Value) Text() string {
	if v.Kind != Str {
		return ""
	}
	return decode(v.raw, v.escaped)
}

// Truthy is bool(value).
func (v Value) Truthy() bool {
	switch v.Kind {
	case Bool:
		return v.raw != nil
	case Int, Float:
		return v.Num() != 0
	case Str:
		return len(v.raw) > 0
	case List, Object:
		return len(v.Items) > 0
	}
	return false
}

func (v Value) Integer() (int64, bool) {
	if v.Kind != Int {
		return 0, false
	}
	n, err := strconv.ParseInt(string(v.raw), 10, 64)
	return n, err == nil
}

// Num is float(value) for a number, and 0 for any other kind.
func (v Value) Num() float64 {
	if v.Kind != Int && v.Kind != Float {
		return 0
	}
	f, _ := strconv.ParseFloat(string(v.raw), 64)
	return f
}

func (v Value) IsNum() bool { return v.Kind == Int || v.Kind == Float }

// Float is float(value): numbers, and strings that spell one.
func (v Value) Float() (float64, bool) {
	switch v.Kind {
	case Int, Float:
		return v.Num(), true
	case Str:
		f, err := strconv.ParseFloat(strings.TrimSpace(v.Text()), 64)
		return f, err == nil
	case Bool:
		if v.True() {
			return 1, true
		}
		return 0, true
	}
	return 0, false
}

// String is str(value) for the scalar kinds.
func (v Value) String() string {
	switch v.Kind {
	case Str:
		return v.Text()
	case Int:
		return string(v.raw)
	case Float:
		return Repr(v.Num())
	case Bool:
		if v.True() {
			return "True"
		}
		return "False"
	}
	return "None"
}

// Any is the value in the form Dumps writes.
func (v Value) Any() any {
	switch v.Kind {
	case Bool:
		return v.True()
	case Int:
		if n, ok := v.Integer(); ok {
			return n
		}
		return v.Num()
	case Float:
		return v.Num()
	case Str:
		return v.Text()
	case List:
		out := make([]any, len(v.Items))
		for i := range v.Items {
			out[i] = v.Items[i].Any()
		}
		return out
	case Object:
		d := &Dict{Keys: v.names, Vals: make([]any, len(v.Items))}
		for i := range v.Items {
			d.Vals[i] = v.Items[i].Any()
		}
		return d
	}
	return nil
}
