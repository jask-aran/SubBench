package store

import (
	"math"
	"path/filepath"
	"testing"
	"time"

	_ "modernc.org/sqlite"
)

// stamp is a moment in hours since 1970, as the database spells it.
func stamp(hours float64) string {
	return time.Unix(int64(hours*3600), 0).UTC().Format(hourLayout)
}

func TestPeersAddTheirSpendInsideTheWindow(t *testing.T) {
	db, err := Open(filepath.Join(t.TempDir(), "x.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	hour := int64(495000)
	at := func(h float64) string { return stamp(float64(hour) + h) }
	if _, err := db.Exec(`INSERT INTO usage_hourly VALUES ('claude', ?, 'claude-opus', 'me', 0, 0, 0, 0, 0, 1, 7.0, '')`, at(1)); err != nil {
		t.Fatal(err)
	}
	peer := []Spend{
		{hour - 200, "claude-opus", 9900}, // before the window
		{hour, "claude-opus", 1000},
		{hour + 1, "claude-opus", 700}, // the same log, copied here
		{hour + 2, "claude-fable-5", 400},
	}
	for _, machine := range []string{"b", "c"} { // c has a copy of all b's logs
		if err := SavePeer(db, "claude", "me", machine, 0, peer); err != nil {
			t.Fatal(err)
		}
	}
	reset := at(5 * 24)
	point := func(account, window string, h float64) Point {
		return Point{Provider: "claude", Account: account, Window: window, Observed: at(h), Resets: reset, HasResets: true, Cost: 1}
	}
	points := []Point{point("me", "weekly", 0.5), point("me", "weekly", 1.5), point("me", "weekly", 2.25), point("me", "weekly", 9),
		point("me", "weekly_fable", 9), point("someone else", "weekly", 9)}
	if err := addPeers(db, points); err != nil {
		t.Fatal(err)
	}
	for i, want := range []float64{6, 11, 12, 15, 5, 1} {
		if math.Abs(points[i].Cost-want) > 1e-9 {
			t.Errorf("reading %d costs %v, want %v", i, points[i].Cost, want)
		}
	}
	if points[3].scoped != 4 {
		t.Errorf("scoped spend is %v, want 4", points[3].scoped)
	}

	// A later message replaces the hours it covers and keeps the ones before.
	if err := SavePeer(db, "claude", "me", "b", hour+2, []Spend{{hour + 2, "claude-opus", 100}}); err != nil {
		t.Fatal(err)
	}
	var rows int
	if err := db.QueryRow("SELECT COUNT(*) FROM peer_usage WHERE machine = 'b'").Scan(&rows); err != nil || rows != 4 {
		t.Errorf("%d rows, %v", rows, err)
	}
}
