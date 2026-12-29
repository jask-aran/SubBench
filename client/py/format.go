// Package py reproduces the Python behaviour that SubBench's figures depend on: how a
// float is printed, rounded and summed, how JSON is written, and what random.Random draws.
// The Go client must give the Python client's answers to the last bit, and stored digests
// and fingerprints are taken over this text.
package py

import (
	"math"
	"slices"
	"strconv"
	"strings"
)

// Repr is repr(float): the shortest text that reads back as the same number.
func Repr(f float64) string {
	switch {
	case math.IsNaN(f):
		return "nan"
	case math.IsInf(f, 1):
		return "inf"
	case math.IsInf(f, -1):
		return "-inf"
	case f == 0:
		if math.Signbit(f) {
			return "-0.0"
		}
		return "0.0"
	}
	if a := math.Abs(f); a >= 1e-4 && a < 1e16 {
		s := strconv.FormatFloat(f, 'f', -1, 64)
		if !strings.Contains(s, ".") {
			s += ".0"
		}
		return s
	}
	return strconv.FormatFloat(f, 'e', -1, 64) // Go also writes at least two exponent digits
}

// Fixed is f"{value:.<digits>f}".
func Fixed(f float64, digits int) string { return strconv.FormatFloat(f, 'f', digits, 64) }

// Percent is f"{value:.<digits>%}".
func Percent(f float64, digits int) string { return Fixed(f*100, digits) + "%" }

// Round is round(value, digits): correctly rounded in decimal, ties to even.
func Round(f float64, digits int) float64 {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return f
	}
	out, _ := strconv.ParseFloat(strconv.FormatFloat(f, 'f', digits, 64), 64)
	return out
}

// Sum is the built-in sum() over floats, which since Python 3.12 carries a compensation
// term (Neumaier). A plain loop differs from it in the last bits.
func Sum(values []float64) float64 {
	var s Summer
	for _, v := range values {
		s.Add(v)
	}
	return s.Total()
}

// Summer is Sum for values that arrive one at a time.
type Summer struct {
	total, comp float64
	started     bool
}

func (s *Summer) Add(x float64) {
	if !s.started {
		s.total, s.started = 0+x, true
		return
	}
	t := s.total + x
	if math.Abs(s.total) >= math.Abs(x) {
		s.comp += (s.total - t) + x
	} else {
		s.comp += (x - t) + s.total
	}
	s.total = t
}

func (s *Summer) Total() float64 {
	if s.comp != 0 && !math.IsInf(s.comp, 0) && !math.IsNaN(s.comp) {
		return s.total + s.comp
	}
	return s.total
}

// Median is statistics.median.
func Median(values []float64) float64 {
	v := slices.Clone(values)
	slices.Sort(v)
	n := len(v)
	if n%2 == 1 {
		return v[n/2]
	}
	return (v[n/2-1] + v[n/2]) / 2
}

// Title is str.title for the ASCII names SubBench titles: "max 5x" becomes "Max 5X".
func Title(s string) string {
	out := []byte(s)
	inWord := false
	for i, c := range out {
		lower, upper := c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z'
		if lower && !inWord {
			out[i] = c - 32
		} else if upper && inWord {
			out[i] = c + 32
		}
		inWord = lower || upper
	}
	return string(out)
}
