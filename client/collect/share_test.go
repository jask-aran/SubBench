package collect

import (
	"testing"
	"time"

	"github.com/jask-aran/SubBench/client/py"
)

// The window in progress resets next week, and the site refuses a week that has not begun.
func TestSharedModelsDatesAWindowByItsStart(t *testing.T) {
	rows := []any{
		py.D("provider", "claude", "window", "weekly", "resets_at", "2027-01-05T07:00:00+00:00", "model", "claude-a", "total_tokens", int64(300)),
		py.D("provider", "claude", "window", "weekly", "resets_at", "2027-01-05T07:00:00+00:00", "model", "claude-b", "total_tokens", int64(100)),
		py.D("provider", "claude", "window", "five_hour", "resets_at", "2027-01-05T07:00:00+00:00", "model", "claude-b", "total_tokens", int64(100)),
	}
	got := string(py.Dumps(sharedModels(rows, "2026-11-23"), py.Style{}))
	want := `[{"provider": "claude", "week": "2026-12-28", "share": {"claude-a": 75, "claude-b": 25}}]`
	if got != want {
		t.Fatalf("got %s, want %s", got, want)
	}
	if day := monday(time.Date(2027, 1, 3, 23, 0, 0, 0, time.UTC)); day != "2026-12-28" {
		t.Fatalf("Sunday belongs to %s", day)
	}
}
