package py

import (
	"math"
	"strings"
	"time"
)

// FromISO is datetime.fromisoformat, with a trailing Z accepted. A time without an offset
// is "naive": aware is false and it is read as UTC.
func FromISO(text string) (t time.Time, aware, ok bool) {
	if strings.HasSuffix(text, "Z") {
		text = text[:len(text)-1] + "+00:00"
	}
	num := func(s string) (int, bool) {
		n := 0
		for _, c := range []byte(s) {
			if c < '0' || c > '9' {
				return 0, false
			}
			n = n*10 + int(c-'0')
		}
		return n, len(s) > 0
	}
	if len(text) < 8 {
		return t, false, false
	}
	var year, month, day int
	var a, b, c bool
	rest := ""
	if text[4] == '-' {
		if len(text) < 10 || text[7] != '-' {
			return t, false, false
		}
		year, a = num(text[:4])
		month, b = num(text[5:7])
		day, c = num(text[8:10])
		rest = text[10:]
	} else {
		year, a = num(text[:4])
		month, b = num(text[4:6])
		day, c = num(text[6:8])
		rest = text[8:]
	}
	if !a || !b || !c || year < 1 || month < 1 || month > 12 || day < 1 || day > 31 {
		return t, false, false
	}
	date := time.Date(year, time.Month(month), day, 0, 0, 0, 0, time.UTC)
	if date.Day() != day {
		return t, false, false
	}
	if rest == "" {
		return date, false, true
	}
	rest = rest[1:] // any single separator
	if rest == "" {
		return t, false, false
	}
	clock, zone, sign := rest, "", 0
	if i := strings.IndexAny(rest, "+-"); i >= 0 {
		clock, zone, sign = rest[:i], rest[i+1:], 1
		if rest[i] == '-' {
			sign = -1
		}
	}
	read := func(s string) (h, m, sec, micro int, ok bool) {
		fraction := ""
		if i := strings.IndexAny(s, ".,"); i >= 0 {
			s, fraction = s[:i], s[i+1:]
			if fraction == "" {
				return 0, 0, 0, 0, false
			}
			if _, digits := num(fraction); !digits {
				return 0, 0, 0, 0, false
			}
			micro, _ = num((fraction + "000000")[:6])
		}
		var parts []string
		if strings.Contains(s, ":") {
			parts = strings.Split(s, ":")
		} else {
			for len(s) > 0 {
				n := min(2, len(s))
				parts = append(parts, s[:n])
				s = s[n:]
			}
		}
		if len(parts) == 0 || len(parts) > 3 || fraction != "" && len(parts) != 3 {
			return 0, 0, 0, 0, false
		}
		for i, part := range parts {
			n, digits := num(part)
			if !digits || len(part) != 2 {
				return 0, 0, 0, 0, false
			}
			switch i {
			case 0:
				h = n
			case 1:
				m = n
			case 2:
				sec = n
			}
		}
		return h, m, sec, micro, h < 24 && m < 60 && sec < 60
	}
	h, m, s, micro, good := read(clock)
	if !good {
		return t, false, false
	}
	location := time.UTC
	if sign != 0 {
		zh, zm, zs, _, good := read(zone)
		if !good {
			return t, false, false
		}
		if offset := sign * (zh*3600 + zm*60 + zs); offset != 0 {
			location = time.FixedZone("", offset)
		}
	}
	return time.Date(year, time.Month(month), day, h, m, s, micro*1000, location), sign != 0, true
}

// ISO is datetime.isoformat() for an aware time, at microsecond precision.
func ISO(t time.Time) string {
	if t.Nanosecond()/1000 == 0 {
		return t.Format("2006-01-02T15:04:05") + offset(t)
	}
	return t.Format("2006-01-02T15:04:05.000000") + offset(t)
}

func offset(t time.Time) string {
	if _, seconds := t.Zone(); seconds%60 != 0 {
		return t.Format("-07:00:00")
	}
	return t.Format("-07:00")
}

// Millis is int(round(moment.timestamp() * 1000)).
func Millis(t time.Time) int64 {
	return int64(math.RoundToEven(float64(t.UnixMicro()) / 1e6 * 1000))
}

// NearestMinute rounds as every stored reset time is rounded.
func NearestMinute(t time.Time) time.Time {
	t = t.Add(30 * time.Second)
	return time.Date(t.Year(), t.Month(), t.Day(), t.Hour(), t.Minute(), 0, 0, t.Location())
}
