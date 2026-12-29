package py

import (
	"math"
	"slices"
	"strconv"
	"unicode/utf16"
	"unicode/utf8"
)

// Dict keeps insertion order, as a Python dict does.
type Dict struct {
	Keys []string
	Vals []any
}

// D builds a Dict from alternating names and values.
func D(pairs ...any) *Dict {
	d := &Dict{Keys: make([]string, 0, len(pairs)/2), Vals: make([]any, 0, len(pairs)/2)}
	for i := 0; i < len(pairs); i += 2 {
		d.Keys = append(d.Keys, pairs[i].(string))
		d.Vals = append(d.Vals, pairs[i+1])
	}
	return d
}

func (d *Dict) Get(key string) any {
	if i := slices.Index(d.Keys, key); i >= 0 {
		return d.Vals[i]
	}
	return nil
}

// Set replaces a value in place, or appends it.
func (d *Dict) Set(key string, value any) {
	if i := slices.Index(d.Keys, key); i >= 0 {
		d.Vals[i] = value
		return
	}
	d.Keys = append(d.Keys, key)
	d.Vals = append(d.Vals, value)
}

func (d *Dict) With(pairs ...any) *Dict {
	out := &Dict{Keys: slices.Clone(d.Keys), Vals: slices.Clone(d.Vals)}
	for i := 0; i < len(pairs); i += 2 {
		out.Set(pairs[i].(string), pairs[i+1])
	}
	return out
}

// Style is the json.dumps options SubBench uses.
type Style struct {
	Compact  bool // separators=(",", ":")
	SortKeys bool
	Unicode  bool // ensure_ascii=False
}

// Dumps is json.dumps.
func Dumps(value any, style Style) []byte { return style.append(nil, value) }

func (s Style) append(b []byte, value any) []byte {
	comma, colon := ", ", ": "
	if s.Compact {
		comma, colon = ",", ":"
	}
	switch v := value.(type) {
	case nil:
		return append(b, "null"...)
	case bool:
		return strconv.AppendBool(b, v)
	case int:
		return strconv.AppendInt(b, int64(v), 10)
	case int64:
		return strconv.AppendInt(b, v, 10)
	case float64:
		return appendFloat(b, v)
	case *float64:
		if v == nil {
			return append(b, "null"...)
		}
		return appendFloat(b, *v)
	case *int64:
		if v == nil {
			return append(b, "null"...)
		}
		return strconv.AppendInt(b, *v, 10)
	case string:
		return s.appendString(b, v)
	case *string:
		if v == nil {
			return append(b, "null"...)
		}
		return s.appendString(b, *v)
	case []string:
		b = append(b, '[')
		for i, item := range v {
			if i > 0 {
				b = append(b, comma...)
			}
			b = s.appendString(b, item)
		}
		return append(b, ']')
	case []*Dict:
		b = append(b, '[')
		for i, item := range v {
			if i > 0 {
				b = append(b, comma...)
			}
			b = s.append(b, item)
		}
		return append(b, ']')
	case []any:
		b = append(b, '[')
		for i, item := range v {
			if i > 0 {
				b = append(b, comma...)
			}
			b = s.append(b, item)
		}
		return append(b, ']')
	case *Dict:
		order := make([]int, len(v.Keys))
		for i := range order {
			order[i] = i
		}
		if s.SortKeys {
			slices.SortStableFunc(order, func(a, c int) int { return compare(v.Keys[a], v.Keys[c]) })
		}
		b = append(b, '{')
		for n, i := range order {
			if n > 0 {
				b = append(b, comma...)
			}
			b = append(s.appendString(b, v.Keys[i]), colon...)
			b = s.append(b, v.Vals[i])
		}
		return append(b, '}')
	case Value:
		return s.append(b, v.Any())
	}
	panic("py.Dumps: unsupported type")
}

func compare(a, b string) int {
	if a < b {
		return -1
	} else if a > b {
		return 1
	}
	return 0
}

func appendFloat(b []byte, f float64) []byte {
	switch {
	case math.IsNaN(f):
		return append(b, "NaN"...)
	case math.IsInf(f, 1):
		return append(b, "Infinity"...)
	case math.IsInf(f, -1):
		return append(b, "-Infinity"...)
	}
	return append(b, Repr(f)...)
}

const hexDigits = "0123456789abcdef"

func (s Style) appendString(b []byte, text string) []byte {
	b = append(b, '"')
	for i := 0; i < len(text); {
		c := text[i]
		if c < utf8.RuneSelf {
			i++
			switch {
			case c == '"' || c == '\\':
				b = append(b, '\\', c)
			case c == '\n':
				b = append(b, `\n`...)
			case c == '\r':
				b = append(b, `\r`...)
			case c == '\t':
				b = append(b, `\t`...)
			case c == '\b':
				b = append(b, `\b`...)
			case c == '\f':
				b = append(b, `\f`...)
			case c < 0x20 || c == 0x7f && !s.Unicode:
				b = appendEscape(b, uint16(c))
			default:
				b = append(b, c)
			}
			continue
		}
		r, size := utf8.DecodeRuneInString(text[i:])
		if s.Unicode {
			b = append(b, text[i:i+size]...)
		} else if r > 0xffff {
			hi, lo := utf16.EncodeRune(r)
			b = appendEscape(appendEscape(b, uint16(hi)), uint16(lo))
		} else {
			b = appendEscape(b, uint16(r))
		}
		i += size
	}
	return append(b, '"')
}

func appendEscape(b []byte, u uint16) []byte {
	return append(b, '\\', 'u', hexDigits[u>>12], hexDigits[u>>8&15], hexDigits[u>>4&15], hexDigits[u&15])
}
