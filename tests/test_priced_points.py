"""Pricing a reading is kept rather than repeated, so the kept answer must be the same one."""
import random
import sqlite3
import time
from datetime import datetime, timedelta, timezone

import pytest

from subbench.store import (
    connect,
    model_mix,
    refresh_priced_points,
    regression_points,
)

COLUMNS = ("provider", "account_id", "window", "observed_at", "used_percent",
           "resets_at", "duration_minutes", "plan", "cost_usd", "cost_age_minutes")


def _import(db, stamp, cost, *, account_id="acct-A", digest=None):
    cursor = db.execute(
        "INSERT INTO imports (imported_at, provider, report, account_id, command, "
        "payload_sha256, raw_json, last_seen_at) VALUES (?, 'codex', 'daily', ?, NULL, ?, '{}', ?)",
        (stamp, account_id, digest or f"hash-{stamp}-{account_id}", stamp),
    )
    db.execute(
        """INSERT INTO usage_rows (import_id, provider, report, period_start, period_end, model,
            input_tokens, cached_input_tokens, cache_write_tokens, cache_read_tokens,
            output_tokens, reasoning_output_tokens, reported_cost_usd, source_path)
           VALUES (?, 'codex', 'daily', '2026-08-01', NULL, NULL, 1, 0, 0, 0, 1, 0, ?, '$')""",
        (cursor.lastrowid, str(cost)),
    )
    return cursor.lastrowid


def _reading(db, stamp, used, *, account_id="acct-A"):
    db.execute(
        """INSERT INTO entitlement_snapshots (observed_at, provider, account_id, window,
            used_percent, resets_at, duration_minutes, source, plan)
           VALUES (?, 'codex', ?, 'weekly', ?, '2026-08-05T00:00:00+00:00', 10080, 'test', 'plus')""",
        (stamp, account_id, used),
    )


def _seed(db):
    for index, (stamp, used, cost) in enumerate([
        ("2026-08-01T00:00:00+00:00", 10.0, 10.0),
        ("2026-08-01T02:00:00+00:00", 30.0, 30.0),
        ("2026-08-01T04:00:00+00:00", 50.0, 50.0),
    ]):
        _import(db, stamp, cost)
        _reading(db, stamp, used)
    db.commit()


def _kept(db):
    return [tuple(row[name] for name in COLUMNS) for row in regression_points(db)]


def _direct(db):
    """The same readings, priced again from nothing."""
    fresh = sqlite3.connect(":memory:")
    fresh.row_factory = sqlite3.Row
    db.commit()
    db.backup(fresh)
    fresh.execute("DELETE FROM priced_points")
    fresh.execute("DELETE FROM meta")
    fresh.commit()
    return _kept(fresh)


def test_kept_prices_match_pricing_every_time(tmp_path):
    db = connect(tmp_path / "s.sqlite3")
    _seed(db)
    assert _kept(db) == _direct(db)


def test_a_second_refresh_does_no_work(tmp_path):
    db = connect(tmp_path / "s.sqlite3")
    _seed(db)
    assert refresh_priced_points(db) == (0, 3)
    assert refresh_priced_points(db) == (0, 0)


def test_a_new_reading_is_priced_without_repricing_the_rest(tmp_path):
    db = connect(tmp_path / "s.sqlite3")
    _seed(db)
    refresh_priced_points(db)
    _import(db, "2026-08-01T06:00:00+00:00", 70.0)
    _reading(db, "2026-08-01T06:00:00+00:00", 70.0)
    db.commit()
    assert refresh_priced_points(db) == (0, 1)
    assert _kept(db) == _direct(db)


def test_an_import_that_overtakes_a_reading_reprices_it(tmp_path):
    """A reading is priced from the newest import at or before it, so a later arrival that
    still predates the reading takes over, and only the readings it overtakes change."""
    db = connect(tmp_path / "s.sqlite3")
    _seed(db)
    _reading(db, "2026-08-01T02:20:00+00:00", 40.0)
    db.commit()
    refresh_priced_points(db)
    before = {row["observed_at"]: row["cost_usd"] for row in regression_points(db)}

    # Seen at 02:10, so it becomes the newest import at or before the 02:20 reading. It is
    # below the timestamp mark from the last refresh, and is caught by its id instead.
    _import(db, "2026-07-31T00:00:00+00:00", 1.0, digest="overtaking")
    db.execute(
        "UPDATE imports SET last_seen_at = ? WHERE payload_sha256 = ?",
        ("2026-08-01T02:10:00+00:00", "overtaking"),
    )
    db.commit()

    stale, added = refresh_priced_points(db)
    assert (stale, added) == (1, 1)
    after = {row["observed_at"]: row["cost_usd"] for row in regression_points(db)}
    assert after["2026-08-01T02:20:00+00:00"] != before["2026-08-01T02:20:00+00:00"]
    # The reading after it was already priced from a newer import and is untouched.
    assert after["2026-08-01T04:00:00+00:00"] == before["2026-08-01T04:00:00+00:00"]
    assert _kept(db) == _direct(db)


def test_pricing_is_kept_per_account(tmp_path):
    db = connect(tmp_path / "s.sqlite3")
    _seed(db)
    _import(db, "2026-08-01T02:00:00+00:00", 99.0, account_id="acct-B")
    _reading(db, "2026-08-01T02:00:00+00:00", 20.0, account_id="acct-B")
    db.commit()
    assert _kept(db) == _direct(db)


def test_a_later_confirmation_keeps_the_report_with_the_reading(tmp_path):
    """The report did not change between its two confirmations, so it is exact in between."""
    db = connect(tmp_path / "s.sqlite3")
    _import(db, "2026-08-01T00:00:00+00:00", 10.0)
    current = _import(db, "2026-08-01T01:00:00+00:00", 25.0)
    _reading(db, "2026-08-01T01:40:00+00:00", 20.0)
    db.commit()
    assert _kept(db) == []  # last confirmed 40 minutes before it, which is too long to trust

    db.execute("UPDATE imports SET last_seen_at = '2026-08-01T02:00:00+00:00' WHERE id = ?", (current,))
    db.commit()
    assert [(row[8], row[9]) for row in _kept(db)] == [(25.0, 0.0)]
    assert _kept(db) == _direct(db)


@pytest.mark.parametrize("seed", range(8))
def test_when_readings_are_priced_does_not_change_the_price(tmp_path, seed):
    rng = random.Random(seed)
    db = connect(tmp_path / "s.sqlite3")
    now, imports = datetime(2026, 8, 1, tzinfo=timezone.utc), []
    for step in range(120):
        now += timedelta(seconds=rng.randrange(20, 2400))
        roll = rng.random()
        if roll < 0.3 or not imports:
            imports.append(_import(db, now.isoformat(), step))
        elif roll < 0.6:  # the newest again, or one that a flaky report brings back
            db.execute("UPDATE imports SET last_seen_at = ? WHERE id = ?",
                       (now.isoformat(), imports[-1] if rng.random() < 0.7 else rng.choice(imports)))
        else:
            _reading(db, now.isoformat(), step / 2)
        if rng.random() < 0.2:
            db.commit()
            refresh_priced_points(db)
    db.commit()
    assert _kept(db) == _direct(db) != []


@pytest.fixture
def clock(monkeypatch):
    def use(zone):
        monkeypatch.setenv("TZ", zone)
        time.tzset()
    yield use
    monkeypatch.undo()
    time.tzset()


@pytest.mark.parametrize("zone, day, resets_at", [
    # 14:00 to 19:00 UTC on 2 November is 01:00 to 06:00 on the 3rd in Sydney.
    ("Australia/Sydney", "2026-11-03", "2026-11-02T19:00:00+00:00"),
    # 02:00 to 07:00 UTC on the 3rd is still the evening of the 2nd in Los Angeles.
    ("America/Los_Angeles", "2026-11-02", "2026-11-03T07:00:00+00:00"),
    ("UTC", "2026-11-02", "2026-11-02T19:00:00+00:00"),
])
def test_a_window_holds_the_spend_of_its_own_local_day(tmp_path, clock, zone, day, resets_at):
    clock(zone)
    db = connect(tmp_path / "s.sqlite3")
    seen = (datetime.fromisoformat(resets_at) - timedelta(hours=1)).isoformat()
    spent = _import(db, seen, 12.5)
    db.execute("UPDATE usage_rows SET period_start = ?, model = 'gpt-5' WHERE import_id = ?", (day, spent))
    _reading(db, seen, 40.0)
    db.execute("UPDATE entitlement_snapshots SET window = 'five_hour', duration_minutes = 300, resets_at = ?", (resets_at,))
    db.commit()
    assert [row[8] for row in _kept(db)] == [12.5]
    assert [row["total_tokens"] for row in model_mix(db)] == [2]


def test_readings_priced_by_an_older_version_are_priced_again_once(tmp_path):
    db = connect(tmp_path / "s.sqlite3")
    _seed(db)
    refresh_priced_points(db)
    db.execute("UPDATE priced_points SET cost_usd = 999")
    db.execute("DELETE FROM meta WHERE key = 'priced_points.pricing'")
    # The import behind the first reading is gone, so that reading keeps its price.
    db.execute("DELETE FROM usage_rows WHERE import_id = 1")
    db.execute("DELETE FROM imports WHERE id = 1")
    db.commit()
    assert refresh_priced_points(db) == (0, 2)
    assert [row["cost_usd"] for row in regression_points(db)] == [999, 30.0, 50.0]
    assert refresh_priced_points(db) == (0, 0)
