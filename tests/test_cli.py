import json

import pytest

from subbench.cli import expand_aliases, main
from subbench.store import connect


@pytest.fixture(autouse=True)
def isolate(monkeypatch, tmp_path):
    """Never read the real machine's configuration during a test."""
    monkeypatch.setenv("SUBBENCH_CONFIG", str(tmp_path / "absent.env"))
    monkeypatch.delenv("SUBBENCH_PUSH_URL", raising=False)
    monkeypatch.delenv("SUBBENCH_PUSH_TOKEN", raising=False)


def _database(tmp_path):
    path = tmp_path / "s.sqlite3"
    db = connect(path)
    for index, (stamp, used, cost) in enumerate([
        ("2026-08-01T00:00:00+00:00", 10.0, 10.0),
        ("2026-08-01T02:00:00+00:00", 30.0, 30.0),
        ("2026-08-01T04:00:00+00:00", 50.0, 50.0),
    ]):
        cursor = db.execute(
            "INSERT INTO imports (imported_at, provider, report, account_id, command, "
            "payload_sha256, raw_json, last_seen_at) VALUES (?, 'codex', 'daily', 'acct-A', NULL, ?, '{}', ?)",
            (stamp, f"hash-{index}", stamp),
        )
        db.execute(
            """INSERT INTO usage_rows (import_id, provider, report, period_start, period_end, model,
                input_tokens, cached_input_tokens, cache_write_tokens, cache_read_tokens,
                output_tokens, reasoning_output_tokens, reported_cost_usd, source_path)
               VALUES (?, 'codex', 'daily', '2026-08-01', NULL, NULL, 1, 0, 0, 0, 1, 0, ?, '$')""",
            (cursor.lastrowid, str(cost)),
        )
        db.execute(
            """INSERT INTO entitlement_snapshots (observed_at, provider, account_id, window,
                used_percent, resets_at, duration_minutes, source, plan)
               VALUES (?, 'codex', 'acct-A', 'weekly', ?, '2026-08-05T00:00:00+00:00', 10080, 'test', 'plus')""",
            (stamp, used),
        )
    db.commit()
    db.close()
    return path


def run(tmp_path, *argv):
    return main(["--database", str(_database(tmp_path)), *argv])


def test_old_command_names_still_work():
    assert expand_aliases(["push"]) == ["sync", "push"]
    assert expand_aliases(["imports"]) == ["data", "imports"]
    assert expand_aliases(["accounts", "--provider", "codex"]) == ["detail", "accounts", "--provider", "codex"]
    assert expand_aliases(["--database", "/x", "push"]) == ["--database", "/x", "sync", "push"]


def test_a_new_command_name_is_left_alone():
    assert expand_aliases(["values", "--tier", "confirmed"]) == ["values", "--tier", "confirmed"]
    assert expand_aliases(["sync", "status"]) == ["sync", "status"]
    assert expand_aliases([]) == []


def test_values_lists_the_measurements(tmp_path, capsys):
    assert run(tmp_path, "values") == 0
    out = capsys.readouterr().out
    assert "ChatGPT Plus" in out
    assert "measurement(s)" in out


def test_values_filters_by_product(tmp_path, capsys):
    assert run(tmp_path, "values", "--product", "Claude") == 0
    assert "No measurements match" in capsys.readouterr().out


def test_values_filters_by_tier(tmp_path, capsys):
    assert run(tmp_path, "values", "--tier", "confirmed") == 0
    out = capsys.readouterr().out
    assert "provisional" not in out


def test_values_emits_json(tmp_path, capsys):
    assert run(tmp_path, "values", "--json") == 0
    rows = json.loads(capsys.readouterr().out)
    assert rows and {"product", "window", "tier", "estimate_usd"} <= set(rows[0])


def test_status_reports_the_database_and_where_it_sends(tmp_path, capsys):
    assert run(tmp_path, "status") == 0
    out = capsys.readouterr().out
    assert "quota readings" in out
    assert "not sending anywhere" in out


def test_push_without_configuration_explains_where_to_put_it(tmp_path, capsys):
    assert run(tmp_path, "sync", "push") == 2
    assert "no endpoint configured" in capsys.readouterr().err


def test_sync_reset_refuses_without_consent(tmp_path, capsys):
    assert run(tmp_path, "sync", "reset") == 2
    assert "--yes" in capsys.readouterr().err


def test_data_reset_refuses_without_consent(tmp_path, capsys):
    assert run(tmp_path, "data", "reset") == 2
    assert "cannot be undone" in capsys.readouterr().err


def test_data_reset_empties_the_database(tmp_path, capsys):
    path = _database(tmp_path)
    assert main(["--database", str(path), "data", "reset", "--yes"]) == 0
    db = connect(path)
    assert db.execute("SELECT COUNT(*) FROM entitlement_snapshots").fetchone()[0] == 0
    assert db.execute("SELECT COUNT(*) FROM usage_rows").fetchone()[0] == 0


def test_data_reset_leaves_nothing_for_the_estimator(tmp_path):
    from subbench.push import build_reports

    path = _database(tmp_path)
    db = connect(path)
    build_reports(db)
    tables = [row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")]
    assert db.execute("SELECT COUNT(*) FROM priced_points").fetchone()[0] > 0
    db.close()
    assert main(["--database", str(path), "data", "reset", "--yes"]) == 0
    db = connect(path)
    assert {name: db.execute(f"SELECT COUNT(*) FROM {name}").fetchone()[0] for name in tables} == dict.fromkeys(tables, 0)


def test_data_prune_refuses_without_consent(tmp_path, capsys):
    assert run(tmp_path, "data", "prune") == 2
    assert "--yes" in capsys.readouterr().err


def test_data_prune_keeps_recent_imports(tmp_path, capsys):
    path = _database(tmp_path)
    assert main(["--database", str(path), "data", "prune", "--days", "36500", "--yes"]) == 0
    assert connect(path).execute("SELECT COUNT(*) FROM usage_rows").fetchone()[0] == 3


def test_data_backup_writes_a_readable_copy(tmp_path):
    path = _database(tmp_path)
    destination = tmp_path / "copies" / "backup.sqlite3"
    assert main(["--database", str(path), "data", "backup", str(destination)]) == 0
    assert connect(destination).execute("SELECT COUNT(*) FROM entitlement_snapshots").fetchone()[0] == 3


def test_data_path_reports_size_and_counts(tmp_path, capsys):
    assert run(tmp_path, "data", "path") == 0
    assert "quota readings" in capsys.readouterr().out


def test_measurements_are_stored_when_derived(tmp_path):
    from subbench.push import VALUE_REPORT_KIND, value_report
    from subbench.store import load_report

    path = _database(tmp_path)
    db = connect(path)
    assert load_report(db, VALUE_REPORT_KIND) is None
    value_report(db)
    stored = load_report(db, VALUE_REPORT_KIND)
    assert stored is not None and stored[1]["windows"]


def test_reading_measurements_does_not_re_derive_them(tmp_path, capsys, monkeypatch):
    """The whole point: a command prints what is stored instead of replaying the estimator."""
    from subbench import cli
    from subbench.push import VALUE_REPORT_KIND, value_report
    from subbench.store import save_report

    path = _database(tmp_path)
    db = connect(path)
    value_report(db)
    save_report(db, VALUE_REPORT_KIND, {
        "windows": [{"product": "Stored Product", "window": "weekly", "tier": "confirmed",
                     "reset_key": "2026-08-05T00:00:00+00:00", "estimate_usd": 42.0,
                     "lower_usd": 40.0, "upper_usd": 44.0, "interval_count": 9,
                     "covered_quota_percent": 50.0, "account_id": None}],
        "products": [], "products_likely": [], "products_open": [], "product_series": [],
    }, "2026-08-05T00:00:00+00:00")
    db.close()

    def explode(_db):
        raise AssertionError("re-derived the estimates instead of reading the stored ones")

    monkeypatch.setattr(cli, "value_report", explode)
    assert main(["--database", str(path), "values"]) == 0
    assert "Stored Product" in capsys.readouterr().out


def test_refresh_re_derives(tmp_path, capsys, monkeypatch):
    from subbench import cli
    from subbench.push import VALUE_REPORT_KIND
    from subbench.store import save_report

    path = _database(tmp_path)
    db = connect(path)
    save_report(db, VALUE_REPORT_KIND, {"windows": [], "products": [], "products_likely": [],
                                        "products_open": [], "product_series": []},
                "2026-08-05T00:00:00+00:00")
    db.close()
    assert main(["--database", str(path), "values"]) == 0
    assert "No measurements match" in capsys.readouterr().out

    assert main(["--database", str(path), "values", "--refresh"]) == 0
    assert "ChatGPT Plus" in capsys.readouterr().out


def test_status_says_how_many_readings_the_measurements_predate(tmp_path, capsys):
    """Stale figures must announce themselves, not sit under a line that reads as fine."""
    from subbench.push import VALUE_REPORT_KIND
    from subbench.store import save_report

    path = _database(tmp_path)
    db = connect(path)
    save_report(db, VALUE_REPORT_KIND, {"windows": [], "products": [], "products_likely": [],
                                        "products_open": [], "product_series": []},
                "2026-08-01T00:30:00+00:00")
    db.close()
    assert main(["--database", str(path), "status"]) == 0
    assert "before 2 of the readings below" in capsys.readouterr().out


def test_status_says_current_when_nothing_arrived_since(tmp_path, capsys):
    from subbench.push import VALUE_REPORT_KIND
    from subbench.store import save_report

    path = _database(tmp_path)
    db = connect(path)
    save_report(db, VALUE_REPORT_KIND, {"windows": [], "products": [], "products_likely": [],
                                        "products_open": [], "product_series": []},
                "2026-09-01T00:00:00+00:00")
    db.close()
    assert main(["--database", str(path), "status"]) == 0
    assert "current" in capsys.readouterr().out
