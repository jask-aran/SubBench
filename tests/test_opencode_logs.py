"""OpenCode's OpenAI replies are Codex subscription usage, and only the account's OAuth ones."""
from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import pytest

from subbench import logs
from subbench.incremental import LogChangeDetector
from subbench.prices import Prices, _bundled

ACCOUNT = "9cb152f0-b5fa-4227-b03a-b5b128c69342"
CREDENTIAL = "cred_openai"


def _message(mid, ms, model, *, inp, out=0, reasoning=0, read=0, write=0,
             provider="openai", credential=CREDENTIAL, completed=True):
    tokens = {"input": inp, "output": out, "reasoning": reasoning,
              "cache": {"read": read, "write": write}}
    data = {
        "model": {"id": model, "providerID": provider},
        "credentialID": credential,
        "time": {"created": ms, **({"completed": ms + 500} if completed else {})},
        "tokens": tokens,
    }
    return (mid, ms, json.dumps(data))


@pytest.fixture
def opencode(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "data"))
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "codex"))
    monkeypatch.setenv("TZ", "UTC")
    monkeypatch.setenv("SUBBENCH_OFFLINE", "1")
    monkeypatch.delenv("CLAUDE_CONFIG_DIR", raising=False)
    (tmp_path / "codex").mkdir()
    (tmp_path / "codex" / "auth.json").write_text(json.dumps(
        {"tokens": {"access_token": "a.e30.b", "account_id": ACCOUNT}}))
    path = tmp_path / "data" / "opencode" / "opencode.db"
    path.parent.mkdir(parents=True)
    con = sqlite3.connect(path)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("""CREATE TABLE credential (
        id TEXT PRIMARY KEY, integration_id TEXT, value TEXT, active INTEGER,
        time_created INTEGER, time_updated INTEGER)""")
    con.execute("""CREATE TABLE session_message (
        id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
        time_created INTEGER, time_updated INTEGER, data TEXT)""")
    con.execute(
        "INSERT INTO credential VALUES (?, 'openai', ?, 1, 1, 1)",
        (CREDENTIAL, json.dumps({"type": "oauth", "metadata": {"accountID": ACCOUNT}})))
    rows = [
        # OpenCode's output excludes reasoning; Codex bills output plus reasoning.
        _message("m1", 1_797_990_000_000, "gpt-6.1-terra", inp=1000, out=200, reasoning=300, read=5000),
        # Another provider, another account, an API-key session, and an empty failed reply.
        _message("m2", 1_797_990_100_000, "gpt-6.1-terra", inp=10, out=1, provider="claude-agent"),
        _message("m3", 1_797_990_200_000, "gpt-6.1-terra", inp=10, out=1, credential="other"),
        _message("m4", 1_797_990_300_000, "gpt-6.1-terra", inp=0, out=0),
        # No `completed` still has billable tokens (a summary/failed turn).
        _message("m5", 1_797_996_400_000, "gpt-6.1-terra", inp=100, out=10, completed=False),
    ]
    con.executemany(
        "INSERT INTO session_message VALUES (?, 's', 'assistant', 0, ?, ?, ?)",
        [(mid, ms, ms, data) for mid, ms, data in rows])
    con.commit()
    yield path
    con.close()


def test_opencode_openai_usage_enters_the_codex_report(opencode):
    reader = logs.LogReader("codex", Prices(_bundled()))
    report = reader.daily()
    (day,) = report["daily"]
    assert day["date"] == "2026-12-23"
    # input is uncached input; cache read sits beside it; output is visible + reasoning.
    assert day["inputTokens"] == 1100
    assert day["cacheReadTokens"] == 5000
    assert day["outputTokens"] == 510
    models = {row["modelName"]: row for row in day["modelBreakdowns"]}
    assert models["gpt-6.1-terra"]["reasoningOutputTokens"] == 300
    assert models["gpt-6.1-terra"]["cost"] > 0


def test_opencode_usage_is_priced_like_codex_and_has_an_hour_bucket(opencode):
    reader = logs.LogReader("codex", Prices(_bundled()))
    hours = reader.hourly()
    day = reader.daily()
    assert sum(bucket["cost_usd"] for bucket in hours.values()) == pytest.approx(day["totals"]["totalCost"])
    # The first message's billed usage: 1000 input, 5000 cached read, 500 output.
    hour = hours[("2026-12-23T01:00:00+00:00", "gpt-6.1-terra")]
    assert hour["requests"] == 1
    assert hour["input_tokens"] == 1000
    assert hour["cache_read_tokens"] == 5000
    assert hour["output_tokens"] == 500
    assert hour["reasoning_output_tokens"] == 300


def test_the_database_is_changed_through_its_wal_and_detected(opencode):
    detector = LogChangeDetector("codex")
    assert detector.scan() is True  # baseline
    assert detector.scan() is False
    con = sqlite3.connect(opencode)
    con.execute(
        "INSERT INTO session_message VALUES (?, 's', 'assistant', 0, ?, ?, ?)",
        ("m6", 1_797_990_500_000, 1_797_990_500_000,
         json.dumps({"model": {"id": "gpt-6.1-terra", "providerID": "openai"},
                     "credentialID": CREDENTIAL, "time": {"created": 1_797_990_500_000},
                     "tokens": {"input": 1, "output": 1, "reasoning": 0,
                                "cache": {"read": 0, "write": 0}}})))
    con.commit()
    assert detector.scan() is True
    con.close()


def test_missing_opencode_database_is_not_an_error(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "none"))
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "codex"))
    reader = logs.LogReader("codex", Prices(_bundled()))
    assert reader.daily()["daily"] == []
    assert reader.hourly() == {}


def test_another_codex_account_does_not_receive_the_usage(opencode):
    con = sqlite3.connect(opencode)
    con.execute("UPDATE credential SET value = ?",
                (json.dumps({"type": "oauth", "metadata": {"accountID": "someone-else"}}),))
    con.commit()
    con.close()
    reader = logs.LogReader("codex", Prices(_bundled()))
    assert reader.daily()["daily"] == []


def test_opencode_spend_maps_to_readings_over_the_same_time(opencode):
    from subbench import opencode_logs
    from subbench.store import connect, refresh_priced_points, regression_points

    db = connect(opencode.parent.parent / "subbench.sqlite3")

    def add_import(stamp, days):
        cursor = db.execute(
            "INSERT INTO imports (imported_at, provider, report, account_id, command, "
            "payload_sha256, raw_json, last_seen_at) VALUES (?, 'codex', 'daily', ?, NULL, ?, '{}', ?)",
            (stamp, ACCOUNT, f"hash-{stamp}", stamp),
        )
        for day, cost in days:
            db.execute(
                """INSERT INTO usage_rows (import_id, provider, report, period_start, period_end,
                       model, input_tokens, cached_input_tokens, cache_write_tokens,
                       cache_read_tokens, output_tokens, reasoning_output_tokens,
                       reported_cost_usd, source_path)
                   VALUES (?, 'codex', 'daily', ?, NULL, NULL, 1, 0, 0, 0, 1, 0, ?, '$')""",
                (cursor.lastrowid, day, str(cost)),
            )

    def reading(stamp, used):
        db.execute(
            """INSERT INTO entitlement_snapshots (observed_at, provider, account_id, window,
                   used_percent, resets_at, duration_minutes, source, plan)
               VALUES (?, 'codex', ?, 'five_hour', ?, '2026-12-23T04:38:00+00:00', 300,
                       'test', 'plus')""",
            (stamp, ACCOUNT, used),
        )

    add_import("2026-12-23T01:30:00+00:00", [("2026-12-22", 5.0)])
    # One reading before the second OpenCode message, one after both.
    reading("2026-12-23T01:45:00+00:00", 20.0)
    add_import("2026-12-23T03:20:00+00:00", [("2026-12-22", 5.0)])
    reading("2026-12-23T03:30:00+00:00", 50.0)
    # A later reading observed after cutover gets spend through its own import instead.
    add_import("2026-12-23T04:10:00+00:00", [("2026-12-22", 5.0), ("2026-12-23", 0.0039)])
    reading("2026-12-23T04:30:00+00:00", 70.0)
    db.commit()

    reader = logs.LogReader("codex", Prices(_bundled()))
    events = reader.opencode_events()
    assert len(events) == 2
    first_cost = 1000 * 1e-6 + 5000 * 5e-8 + 500 * 5e-6
    second_cost = first_cost + (100 * 1e-6 + 10 * 5e-6)
    cutover = "2026-12-23T04:00:00+00:00"
    assert opencode_logs.attribute_history(
        db, events, reader.prices, account_id=ACCOUNT, cutover_at=cutover) == 2
    # The marker makes the operation one-time and idempotent.
    assert opencode_logs.attribute_history(
        db, events, reader.prices, account_id=ACCOUNT, cutover_at=cutover) == 0

    refresh_priced_points(db)
    costs = {row["observed_at"]: row["cost_usd"] for row in regression_points(db, "codex")}
    assert costs["2026-12-23T01:45:00+00:00"] == pytest.approx(5.0 + first_cost)
    assert costs["2026-12-23T03:30:00+00:00"] == pytest.approx(5.0 + second_cost)
    assert costs["2026-12-23T04:30:00+00:00"] == pytest.approx(5.0 + 0.0039)
