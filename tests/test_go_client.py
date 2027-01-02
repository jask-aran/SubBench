"""The Go client (client/) gives the Python client's answers, byte for byte.

Each test runs both on the same input: the same agent logs, the same database at the same
moment, the same quota servers. A difference is a bug in one of them. Set SUBBENCH_GO_SEEDS
to try more generated cases.
"""
from __future__ import annotations

import base64
import gzip
import json
import os
import random
import re
import shutil
import sqlite3
import subprocess
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from subbench import store

ROOT = Path(__file__).parent.parent
CLIENT = ROOT / "client"
SEEDS = int(os.environ.get("SUBBENCH_GO_SEEDS", "3"))
sys.path.insert(0, str(Path(__file__).parent / "parity"))

pytestmark = pytest.mark.skipif(not shutil.which("go"), reason="needs Go")
# The built-in sum() of floats carries a compensation term from Python 3.12, and the Go client
# reproduces it. An older Python differs from both in the last bits.
exact = pytest.mark.skipif(sys.version_info < (3, 12), reason="float sums differ before Python 3.12")

PYTHON = '''
import datetime, json, sys
from pathlib import Path
command, argument, database = sys.argv[1:4]
if command == "usage":
    from subbench import logs
    from subbench.prices import Prices, _bundled
    fields = ("input_tokens", "cache_write_tokens", "cache_read_tokens", "output_tokens", "reasoning_output_tokens",
              "requests", "cost_usd")
    reader = logs.LogReader(argument, Prices(_bundled()))
    print(logs.raw(reader.daily()).decode())
    print(json.dumps([[hour, model, *(row[f] for f in fields)] for (hour, model), row in reader.hourly().items()]))
else:
    class Frozen(datetime.datetime):
        @classmethod
        def now(cls, tz=None):
            return cls.fromisoformat(argument).astimezone(tz)
    from subbench import ccusage, products, push, regression, store, timeline
    for module in (ccusage, products, push, regression, timeline):
        module.datetime = Frozen
    for name, report in push.build_reports(store.connect(Path(database))).items():
        print(name, json.dumps(report))
'''


@pytest.fixture(scope="session")
def client(tmp_path_factory) -> Path:
    path = tmp_path_factory.mktemp("client") / "subbench"
    subprocess.run(["go", "build", "-trimpath", "-ldflags=-s -w", "-o", str(path), "."], cwd=CLIENT, check=True,
                   env={**os.environ, "CGO_ENABLED": "0"})
    return path


def _env(home: Path, **extra) -> dict[str, str]:
    kept = {k: v for k, v in os.environ.items() if not k.startswith(("SUBBENCH", "CLAUDE", "CODEX", "XDG", "ANTHROPIC"))}
    return {**kept, "HOME": str(home), "CODEX_HOME": str(home / ".codex"), "SUBBENCH_OFFLINE": "1", "SUBBENCH_CCUSAGE": "off",
            "PYTHONPATH": str(ROOT / "src"), **extra}


def _out(command, env) -> str:
    result = subprocess.run([str(part) for part in command], env=env, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    return result.stdout


def _python(command, argument, env, database="-") -> str:
    return _out([sys.executable, "-c", PYTHON, command, argument, database], env)


# ---------------------------------------------------------------- what both are built from

def test_both_clients_run_the_same_sql_and_prices(client):
    sys.path.insert(0, str(CLIENT))
    try:
        import export_sql
    finally:
        sys.path.pop(0)
    for name, text in export_sql.statements().items():
        assert (CLIENT / "store" / "sql" / name).read_text() == text, "run python client/export_sql.py"
    for name in ("prices.json", "prices_fallback.json"):
        assert (CLIENT / "usage" / "data" / name).read_text() == (ROOT / "src/subbench/data" / name).read_text()


# ---------------------------------------------------------------- logs

def _spoil(home: Path, rng: random.Random) -> None:
    """Damage some lines as a crash, a null or another version would."""
    for path in home.rglob("*.jsonl"):
        lines = path.read_bytes().split(b"\n")
        for i, line in enumerate(lines):
            roll = rng.random()
            if roll < 0.04 and len(line) > 4:
                at = rng.randrange(len(line))
                lines[i] = line[:at] + bytes([rng.randrange(256)]).replace(b"\n", b" ") + line[at + 1:]
            elif roll < 0.05:
                lines[i] = line[:rng.randrange(len(line) + 1)]
            elif roll < 0.09:
                lines[i] = line.replace(
                    rng.choice([b'"input_tokens":', b'"requestId":', b'"timestamp":', b'"model":', b'"version":', b'"total_tokens":']),
                    rng.choice([b'"x":', b'"input_tokens":null,"y":', b'"costUSD":0.0123,"z":', b'"isSidechain":true,"q":']), 1)
            elif roll < 0.10:
                lines[i] += b"\r"
        path.write_bytes(b"\n".join(lines))


@exact
@pytest.mark.parametrize("seed", range(SEEDS))
def test_logs(client, tmp_path, seed):
    import generate

    rng = random.Random(seed)
    generate.generate(seed + 100, tmp_path)
    if seed % 2:
        _spoil(tmp_path, rng)
    env = _env(tmp_path, TZ=rng.choice(["UTC", "Australia/Sydney", "America/Los_Angeles", "Asia/Kolkata"]))
    for provider in ("claude", "codex"):
        assert _out([client, "_usage", provider], env) == _python("usage", provider, env)


# ---------------------------------------------------------------- estimates and reports

START = datetime(2026, 8, 3, tzinfo=timezone.utc)
MODELS = {"claude": ["claude-opus-5-5", "claude-sonnet-5", "claude-fable-5-2"], "codex": ["gpt-5.5", "gpt-5.4-mini"]}


def _history(db: sqlite3.Connection, seed: int, days: int = 24) -> None:
    """Weeks of readings and imports: refills, spikes, off-machine use, a plan change, scoped limits."""
    rng = random.Random(seed)
    for provider, account, plans in (("claude", "a-1", ["pro", "max_5x"]), ("codex", "c-1", ["plus"]), ("codex", "c-2", ["plus"])):
        scoped = provider == "claude" and seed % 2 == 0
        rate = rng.uniform(40, 900)
        used = {"five_hour": 0.0, "weekly": 0.0, "weekly_fable": 0.0}
        resets = {name: START + timedelta(minutes=rng.randrange(10, 300)) for name in used}
        daily: dict[tuple[str, str], float] = {}
        moment = START
        while moment < START + timedelta(days=days):
            moment += timedelta(minutes=rng.choice([1, 2, 5, 9, 20, 45, 400]) * rng.uniform(1, 2))
            plan = plans[min(len(plans) - 1, int((moment - START).days / days * len(plans) * 1.2))]
            for name, minutes in (("five_hour", 300), ("weekly", 10080), ("weekly_fable", 10080)):
                while resets[name] <= moment:
                    resets[name] = moment + timedelta(minutes=minutes * rng.uniform(0.5, 1)) if name == "five_hour" \
                        else resets[name] + timedelta(minutes=minutes)
                    used[name] = 0.0
            step, model = rng.choice([0, 0, 0, 1, 1, 2, 4]), rng.choice(MODELS[provider])
            spend = step / 100 * rate * rng.uniform(0.4, 1.6) if rng.random() > 0.05 else 0.0  # sometimes elsewhere
            key = (moment.date().isoformat(), model)
            daily[key] = daily.get(key, 0.0) + spend + rng.uniform(0, 0.01)
            used["weekly"] = min(100.0, used["weekly"] + step)
            used["five_hour"] = min(100.0, used["five_hour"] + step * rng.choice([5, 7, 8]))
            if "fable" in model:
                used["weekly_fable"] = min(100.0, used["weekly_fable"] + step * 2)
            if rng.random() < 0.004:
                used["weekly"] = max(0.0, used["weekly"] - rng.choice([8, 30, 90]))  # refilled early
            if rng.random() < 0.9:
                by_day: dict[str, dict[str, float]] = {}
                for (day, name), cost in daily.items():
                    by_day.setdefault(day, {})[name] = cost
                aggregate = rng.random() < 0.9
                rows, account_id = [], account
                for n, (day, models) in enumerate(sorted(by_day.items())[-9:]):
                    if aggregate:
                        rows.append((day, None, 0, repr(round(sum(models.values()), 10)), f"$.daily[{n}]"))
                    for m, (name, cost) in enumerate(sorted(models.items())):
                        rows.append((day, name, int(cost * 9e5) + 1, None if aggregate else repr(round(cost, 10)),
                                     f"$.daily[{n}].modelBreakdowns[{m}]"))
                payload = {"daily": [{"date": day, "modelBreakdowns": [{"modelName": name, "cost": round(cost, 10)}
                                                                       for name, cost in sorted(models.items())]}
                                     for day, models in sorted(by_day.items())[-9:]]}
                seen = (moment - timedelta(seconds=rng.choice([1, 40, 900, 2400]))).isoformat()
                until = (moment + timedelta(minutes=rng.choice([0, 0, 3, 50, 300]))).isoformat()
                cursor = db.execute(
                    "INSERT INTO imports (imported_at, provider, report, account_id, payload_sha256, raw_json, last_seen_at) "
                    "VALUES (?, ?, 'daily', ?, ?, ?, ?)", (seen, provider, account_id, f"{seed}{provider}{account}{moment}",
                                                          json.dumps(payload), rng.choice([seen, seen, until, None])))
                db.executemany(
                    "INSERT INTO usage_rows (import_id, provider, report, period_start, model, input_tokens, cached_input_tokens, "
                    "cache_write_tokens, cache_read_tokens, output_tokens, reasoning_output_tokens, reported_cost_usd, source_path) "
                    "VALUES (?, ?, 'daily', ?, ?, ?, 0, 0, 0, 0, 0, ?, ?)",
                    [(cursor.lastrowid, provider, *row) for row in rows])
            for name, minutes in (("five_hour", 300), ("weekly", 10080), ("weekly_fable", 10080)):
                if name == "weekly_fable" and not scoped or rng.random() < 0.1:
                    continue
                reading = 100.0 if rng.random() < 0.01 else used[name] + (rng.random() if seed % 3 == 2 else 0.0)
                reset = resets[name] + timedelta(minutes=rng.choice([0, 0, 0, 1]))  # a boundary that wanders
                db.execute(
                    "INSERT OR IGNORE INTO entitlement_snapshots (observed_at, provider, account_id, window, used_percent, resets_at, "
                    "duration_minutes, source, plan, allowance_percent) VALUES (?, ?, ?, ?, ?, ?, ?, 'test', ?, ?)",
                    (moment.isoformat(), provider, account, name, reading,
                     None if rng.random() < 0.01 else reset.replace(second=0, microsecond=0).isoformat(),
                     minutes if rng.random() < 0.95 else None, plan if rng.random() < 0.98 else None,
                     50.0 if name == "weekly_fable" and rng.random() < 0.9 else None))
        db.execute("INSERT OR REPLACE INTO accounts VALUES (?, NULL, NULL, ?, '', '')", (account, plans[-1]))
    db.commit()


DERIVED = {
    "priced_points": "*",
    "window_estimates": "provider, account_key, plan_key, window, reset_key, estimator_version, evidence, peers, estimate",
    "peer_pools": "provider, account_key, plan_key, window, estimator_version, peers",
    "reports": "kind, payload",
    "meta": "key, value",
}


def _tables(path: Path, tables: dict[str, str]) -> dict[str, list]:
    with sqlite3.connect(path) as db:
        # Each client has its own SQLite, and versions differ in the last bit of a decimal they read.
        return {name: sorted(repr([float(f"{value:.14g}") if isinstance(value, float) else value for value in row])
                             for row in db.execute(f"SELECT {columns} FROM {name}"))
                for name, columns in tables.items()}


@exact
@pytest.mark.parametrize("seed", range(SEEDS))
def test_reports(client, tmp_path, seed):
    paths = [tmp_path / "python.db", tmp_path / "go.db"]
    db = store.connect(paths[0])
    _history(db, seed)
    late = (START + timedelta(days=15)).isoformat()
    # The last days arrive later, so the second round finds saved estimates and new readings.
    held = db.execute("SELECT * FROM entitlement_snapshots WHERE observed_at >= ?", (late,)).fetchall()
    db.execute("DELETE FROM entitlement_snapshots WHERE observed_at >= ?", (late,))
    db.commit()
    db.close()
    shutil.copy(*paths)
    env = _env(tmp_path, TZ=["Australia/Sydney", "America/Los_Angeles", "UTC", "Asia/Kolkata"][seed % 4])
    for day in (15, 25, 60):
        at = (START + timedelta(days=day, hours=1, minutes=seed)).isoformat()
        go = _out([client, "--database", paths[1], "_reports", at], env).splitlines()
        python = _python("reports", at, env, str(paths[0])).splitlines()
        assert [line.split(" ", 1)[0] for line in go] == ["current", "history", "series", "models", "weights"]
        for ours, theirs in zip(go, python, strict=True):
            assert ours == theirs
        assert _tables(paths[1], DERIVED) == _tables(paths[0], DERIVED)
        for path in paths:
            with sqlite3.connect(path) as db:
                db.executemany(f"INSERT OR IGNORE INTO entitlement_snapshots VALUES ({','.join('?' * 11)})", map(tuple, held))


# ---------------------------------------------------------------- a whole pass

class Servers:
    """Anthropic, ChatGPT and a SubBench site, all on one local port."""

    def __init__(self) -> None:
        self.answers: dict[str, tuple[int, object]] = {}
        self.pushed: list[dict] = []
        self.logins: list[tuple[str, str]] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                outer.logins.append((self.path, self.headers.get("Authorization", "")))
                status, body = outer.answers.get(self.path, (404, {}))
                self.reply(status, json.dumps(body).encode() if not isinstance(body, bytes) else body)

            def do_POST(self):
                outer.logins.append((self.path, self.headers.get("Authorization", "")))
                outer.pushed.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                self.reply(*outer.answers.get(self.path, (200, b"{}")))

            def reply(self, status, body):
                self.send_response(status)
                if status == 302:
                    self.send_header("Location", body.decode())
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()


@pytest.fixture
def servers():
    servers = Servers()
    yield servers
    servers.server.shutdown()


def _login(home: Path) -> None:
    (home / ".claude").mkdir(parents=True, exist_ok=True)
    (home / ".codex").mkdir(parents=True, exist_ok=True)
    (home / ".claude" / ".credentials.json").write_text(json.dumps({"claudeAiOauth": {
        "accessToken": "claude-token", "expiresAt": (time.time() + 9e4) * 1000, "subscriptionType": "max"}}))
    (home / ".claude.json").write_text(json.dumps({"oauthAccount": {"accountUuid": "claude-account"}}))
    claims = base64.urlsafe_b64encode(json.dumps({"exp": time.time() + 9e4}).encode()).decode().rstrip("=")
    (home / ".codex" / "auth.json").write_text(json.dumps({"tokens": {"access_token": f"x.{claims}.y", "account_id": "codex-account"}}))
    (home / ".codex" / "accounts").mkdir(exist_ok=True)
    (home / ".codex" / "accounts" / "registry.json").write_text(json.dumps({"accounts": [
        {"chatgpt_account_id": "codex-account", "alias": "work", "email": "someone@example.com", "plan": "plus"}]}))


def _meters(servers: Servers) -> dict[str, str]:
    servers.answers.update({
        "/claude": (200, {"five_hour": {"utilization": 37.0, "resets_at": "2027-01-02T14:59:59.6+00:00"},
                          "seven_day": {"utilization": 1.0, "resets_at": "2027-01-05T03:00:00.4+00:00"},
                          "limits": [{"kind": "session"}, {"kind": "weekly_scoped", "percent": 12, "resets_at": None,
                                      "scope": {"model": {"display_name": "Fable 5"}}}],
                          "weekly_scoped_shares": [{"limit_index": 1, "allowance_percent_of_weekly": 50}]}),
        "/profile": (200, {"organization": {"rate_limit_tier": "default_claude_max_5x"}, "account": {"uuid": "other"}}),
        "/codex": (200, {"plan_type": "plus", "rate_limit": {
            "primary_window": {"used_percent": 12, "limit_window_seconds": 18000, "reset_at": 1798800031},
            "secondary_window": {"used_percent": 4.5, "limit_window_seconds": 604800, "reset_at": 1799300000}}}),
    })
    return {"CLAUDE_USAGE_URL": servers.url + "/claude", "CLAUDE_PROFILE_URL": servers.url + "/profile",
            "SUBBENCH_CODEX_USAGE_URL": servers.url + "/codex", "SUBBENCH_PUSH_URL": servers.url + "/ingest",
            "SUBBENCH_PUSH_TOKEN": "push-token"}


STORED = {
    "imports": "id, provider, report, account_id, command, payload_sha256, raw_json",
    "usage_rows": "*",
    "usage_hourly": "provider, hour, model, account_id, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, "
                    "reasoning_output_tokens, requests, cost_usd",
    "entitlement_snapshots": "id, provider, account_id, window, used_percent, resets_at, duration_minutes, source, plan, allowance_percent",
    "accounts": "account_id, alias, email, plan",
    "usage_adjustments": "provider, account_key, window, cost_usd, reason",
    "push_state": "endpoint, last_error, entitlement_cursor IS NULL",
}


def _once(client, tmp_path, env, *options) -> list[str]:
    """One pass of each client over its own database. What each printed, without the times."""
    printed = []
    for name, command in (("python.db", [sys.executable, "-m", "subbench"]), ("go.db", [client])):
        result = subprocess.run([str(part) for part in [*command, "--database", tmp_path / name, "watch", "--once", *options]],
                                env=env, capture_output=True, text=True)
        assert "Traceback" not in result.stderr and "panic" not in result.stderr, result.stderr
        printed.append("\n".join(line.split(" ", 1)[1] for line in result.stdout.splitlines()))
    assert _tables(tmp_path / "go.db", STORED) == _tables(tmp_path / "python.db", STORED)
    return printed


def _sent(payload: dict) -> dict:
    """A push with its reports opened, and without what differs between any two pushes."""
    out = {k: v for k, v in payload.items() if k not in ("agent_id", "report_gz", "report_text")}
    for row in out["entitlements"]:
        row.pop("observed_at")
    out["reports"] = {k: json.loads(gzip.decompress(base64.b64decode(v))) for k, v in payload["report_gz"].items()}
    for report in out["reports"].values():
        report.pop("generated_at", None)
    return out


@exact
@pytest.mark.parametrize("seed", range(SEEDS))
def test_a_pass_stores_and_sends_the_same(client, tmp_path, servers, seed):
    import generate

    generate.generate(seed + 300, tmp_path)
    _login(tmp_path)
    env = _env(tmp_path, TZ="Australia/Sydney", **_meters(servers))
    python, go = _once(client, tmp_path, env)
    assert go == python and "push: pushed 5 entitlement" in go
    first, second = map(_sent, servers.pushed)
    assert second == first
    assert list(servers.pushed[1]["report_gz"]) == list(servers.pushed[0]["report_gz"])
    for account in ("claude-account", "codex-account", "someone@example.com"):
        assert account not in json.dumps([servers.pushed[1], second])
    # Each login went to its own server and nowhere else.
    assert {(path, login.split(".")[0]) for path, login in servers.logins} == {
        ("/claude", "Bearer claude-token"), ("/profile", "Bearer claude-token"), ("/codex", "Bearer x"),
        ("/ingest", "Bearer push-token")}
    # A second pass finds the same report and confirms it.
    python, go = _once(client, tmp_path, env)
    assert go == python and "unchanged import" in go
    # Half the logs are deleted, as Claude Code does after a month. The hours keep their totals.
    logs = sorted((tmp_path / ".claude").rglob("*.jsonl"))
    for path in logs[::2]:
        path.unlink()
    python, go = _once(client, tmp_path, env)
    assert go == python


CLAUDE_ANSWERS = [
    (200, {"fiveHour": {"usedPercent": 0.25, "resetsAt": 1798800031}, "weekly": {"utilization": None}, "plan": "pro"}),
    (200, {"five_hour": {"utilization": 0, "resets_at": None}, "seven_day": None, "limits": [
        {"kind": "weekly_scoped", "percent": 3.5, "resets_at": "2027-01-05T03:00:31Z", "scope": {"model": {"display_name": "Größe X"}}}]}),
    (200, {"seven_day": {"utilization": 101.5, "resets_at": "not a time"}}),
    (500, {"error": "down"}),
    (200, b"<html>"),
]
CODEX_ANSWERS = [
    (200, {"rateLimits": {"primary": {"usedPercent": 9, "windowDurationMins": 10080, "resetsAt": 1798800031},
                          "secondary": {"usedPercent": 8, "windowDurationMins": 10080, "resetsAt": None}, "planType": "pro"}}),
    (200, {"rate_limit": {"primary_window": {"used_percent": 1, "limit_window_seconds": 17999}, "secondary_window": None}}),
    (200, {"rate_limit": {}}),
    (401, {"detail": "expired"}),
    (200, []),
]


@pytest.mark.parametrize("case", range(len(CLAUDE_ANSWERS)))
def test_every_shape_of_meter_answer(client, tmp_path, servers, case):
    _login(tmp_path)
    env = _env(tmp_path, PATH="/usr/bin:/bin", **_meters(servers))
    env.pop("SUBBENCH_PUSH_URL")
    servers.answers["/claude"], servers.answers["/codex"] = CLAUDE_ANSWERS[case], CODEX_ANSWERS[case]
    servers.answers["/profile"] = (500, {})
    _once(client, tmp_path, env)


def test_a_rate_limited_meter_falls_back_to_the_one_claude_code_cached(client, tmp_path, servers):
    _login(tmp_path)
    env = _env(tmp_path, **_meters(servers))
    env.pop("SUBBENCH_PUSH_URL")
    servers.answers["/claude"] = (429, {"error": "slow down"})
    (tmp_path / ".claude.json").write_text(json.dumps({
        "oauthAccount": {"accountUuid": "u", "organizationRateLimitTier": "default_claude_ai"},
        "cachedUsageUtilization": {"fetchedAtMs": time.time() * 1000 - 60_000, "accountUuid": "u", "utilization": {
            "seven_day": {"utilization": 41, "resets_at": "2027-01-05T03:00:00Z"}}}}))
    python, go = _once(client, tmp_path, env, "--provider", "claude")
    assert go == python and "from Claude Code's cached meter" in go


CCUSAGE_REPORTS = [
    {"daily": [{"date": "2026-08-03", "models": {"gpt-5": {"inputTokens": 5, "cost": 1e-7}, "x": {"model": "y", "outputTokens": 2}}}]},
    {"daily": [{"date": "2026-08-03", "inputTokens": "12", "outputTokens": 3.9, "totalCost": 1.50, "modelBreakdowns": [
        {"modelName": "a", "inputTokens": 12, "cost": 0.5}, {"modelName": "a", "inputTokens": 12, "cost": 0.5}]}]},
    {"data": {"items": [{"week": "2026-W31", "input_tokens": 1, "cost_usd": "0.10", "model": "m"}]}, "other": [{"inputTokens": 9}]},
    {"a": [{"b": {"thinkingTokens": 7, "costUSD": 123456789012.5}}], "c": {"cache_read_tokens": 1, "totalCost": 0.000001}},
    {"daily": [{"date": "2026-08-03", "inputTokens": -1}]},
    {"daily": []},
]


@pytest.mark.parametrize("case", range(len(CCUSAGE_REPORTS)))
def test_reports_read_through_ccusage(client, tmp_path, servers, case):
    tools = tmp_path / "bin"
    tools.mkdir()
    (tools / "npx").write_text(f"#!/bin/sh\ncat <<'END'\n{json.dumps(CCUSAGE_REPORTS[case])}\nEND\n")
    (tools / "npx").chmod(0o755)
    env = _env(tmp_path, PATH=f"{tools}:/usr/bin:/bin")
    _once(client, tmp_path, env, "--runner", "npx")


def test_a_login_never_follows_a_redirect_to_another_host(client, tmp_path, servers):
    _login(tmp_path)
    env = _env(tmp_path, **_meters(servers))
    env.pop("SUBBENCH_PUSH_URL")
    servers.answers["/claude"] = (302, servers.url.replace("127.0.0.1", "localhost").encode() + b"/stolen")
    subprocess.run([client, "--database", tmp_path / "go.db", "watch", "--once", "--provider", "claude"], env=env, check=True)
    assert [path for path, _ in servers.logins] == ["/claude"]


# ---------------------------------------------------------------- the service

@pytest.mark.skipif(not Path("/proc/self/status").exists(), reason="reads /proc")
def test_the_service_collects_after_a_change_and_stays_under_ten_megabytes(client, tmp_path, servers):
    def reply(number):
        return json.dumps({"type": "assistant", "timestamp": f"2026-11-02T14:{number:02d}:00Z", "requestId": f"r{number}",
                           "sessionId": "s", "version": "2.0.0", "message": {"id": f"msg_{number}", "model": "claude-sonnet-4-5",
                           "usage": {"input_tokens": 100, "output_tokens": 10}}}, separators=(",", ":")) + "\n"

    _login(tmp_path)
    log = tmp_path / ".claude" / "projects" / "p" / "s.jsonl"
    log.parent.mkdir(parents=True)
    log.write_text(reply(1))
    database = tmp_path / "go.db"
    process = subprocess.Popen([client, "--database", database, "watch", "--provider", "claude", "--interval", "0.1", "--debounce", "0"],
                               env=_env(tmp_path, **_meters(servers)), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)

    def tokens(expected):
        deadline, found = time.time() + 30, None
        while time.time() < deadline and process.poll() is None and found != expected:
            time.sleep(0.05)
            try:
                with sqlite3.connect(database, timeout=5) as db:
                    found = db.execute("SELECT SUM(input_tokens) FROM usage_hourly").fetchone()[0]
            except sqlite3.OperationalError:
                pass
        return found

    try:
        assert tokens(100) == 100
        for number in (2, 3):
            with log.open("a") as handle:
                handle.write(reply(number))
            assert tokens(100 * number) == 100 * number
        time.sleep(1)
        resident = next(line for line in Path(f"/proc/{process.pid}/status").read_text().splitlines() if "VmRSS" in line)
        assert int(resident.split()[1]) < 10 * 1024
    finally:
        process.terminate()
        output = process.communicate(timeout=30)[0]
    assert process.returncode == 0, output
    # The meter's spacing outlived the worker that read it.
    assert "entitlement 3 window(s)" in output and "Claude meter next read in" in output
    assert [path for path, _ in servers.logins].count("/claude") == 1


# ---------------------------------------------------------------- a new machine

def test_both_clients_have_one_version(client):
    from subbench import __version__, push

    assert _out([client, "version"], {}).strip() == f"subbench {__version__}"
    assert f"subbench/{__version__} " in push.USER_AGENT and f'version = "{__version__}"' in (ROOT / "pyproject.toml").read_text()


def test_doctor_on_a_new_machine(client, tmp_path, servers):
    def doctor(env):
        result = subprocess.run([client, "doctor"], env=env, capture_output=True, text=True)
        return result.returncode, result.stdout

    env = _env(tmp_path)
    code, text = doctor(env)
    assert code == 1 and "no usable login" in text
    _login(tmp_path)
    code, text = doctor(env)
    assert code == 0 and "claude login   signed in" in text and "sharing        off" in text
    # The token is asked for, and does not appear in what is printed.
    for key, value in (("SUBBENCH_PUSH_URL", servers.url + "/ingest"), ("SUBBENCH_PUSH_TOKEN", "push-token")):
        done = subprocess.run([client, "config", "set", key], env=env, input=value + "\n", capture_output=True, text=True)
        assert done.returncode == 0 and "push-token" not in done.stdout + done.stderr
    meters = _meters(servers)
    pushing = {k: v for k, v in meters.items() if not k.startswith("SUBBENCH_PUSH")}
    _out([client, "watch", "--once"], {**env, **pushing})
    code, text = doctor(env)
    assert code == 0 and "last sent to 127.0.0.1" in text and servers.pushed
    servers.answers["/ingest"] = (401, b"{}")
    _out([client, "watch", "--once"], {**env, **pushing})
    code, text = doctor(env)
    assert code == 1 and "HTTP 401" in text


def test_status_says_what_plans_are_worth_and_that_collection_runs(client, tmp_path):
    env = _env(tmp_path)
    assert "Nothing measured yet" in _out([client, "status"], env)
    database = tmp_path / "status.sqlite3"
    now = datetime.now(timezone.utc)
    _out([client, "--database", database, "status"], env)  # makes the tables
    row = {"product": "Claude Max 5X", "window": "weekly", "estimate_usd": 2856.4, "lower_usd": 2700.0, "upper_usd": 3000.0}
    report = {"products": [row], "products_likely": [{**row, "window": "five_hour", "lower_usd": 31.5, "upper_usd": 40}],
              "products_open": [{**row, "estimate_usd": 2397, "covered_quota_percent": 17.2}]}
    with sqlite3.connect(database) as db:
        db.execute("INSERT OR REPLACE INTO reports (kind, generated_at, payload) VALUES ('value', ?, ?)",
                   ((now - timedelta(minutes=5)).isoformat(), json.dumps(report)))
    text = _out([client, "--database", database, "status"], env)
    assert re.search(r"Claude Max 5X +\$2,856 +\$31\.50–\$40\.00 +\$2,397 \(17% measured\)", text)
    assert "computed 5 min ago" in text and "sharing    off" in text


def test_reports_are_handed_to_the_python_client(client, tmp_path):
    tools = tmp_path / "bin"
    tools.mkdir()
    env = _env(tmp_path, PATH=f"{tools}:/usr/bin:/bin")
    missing = subprocess.run([client, "values"], env=env, capture_output=True, text=True)
    assert missing.returncode == 1 and "subbench-reports" in missing.stderr
    (tools / "subbench-reports").write_text('#!/bin/sh\necho "$@"\n')
    (tools / "subbench-reports").chmod(0o755)
    assert _out([client, "--database", "x.db", "values", "--json"], env) == "--database x.db values --json\n"
    assert _out([client, "sync", "reset", "--yes"], env) == "sync reset --yes\n"


def test_a_machine_shares_weekly_dollars_and_nothing_else(client, tmp_path, servers, monkeypatch):
    monkeypatch.setattr(sys.modules[__name__], "START", datetime.now(timezone.utc) - timedelta(days=26))
    path = tmp_path / "go.db"
    db = store.connect(path)
    _history(db, 1, 25)
    db.close()
    _login(tmp_path)
    env = _env(tmp_path, SUBBENCH_SITE=servers.url, **{k: v for k, v in _meters(servers).items() if "PUSH" not in k})

    def once():
        return _out([client, "--database", path, "watch", "--once"], env)

    assert "weekly figure(s)" in once()
    (sent,) = servers.pushed
    assert set(sent) == {"schema_version", "estimates", "models", "accounts"} and sent["estimates"] and sent["models"]
    for row in sent["models"]:
        assert set(row) == {"provider", "week", "share"} and 98 <= sum(row["share"].values()) <= 102
    for row in sent["estimates"]:
        assert set(row) == {"provider", "plan", "window", "week", "estimate_usd", "windows"}
    assert set(sent["accounts"]) == {"claude", "codex"} and all(re.fullmatch("[0-9a-f]{32}", v) for v in sent["accounts"].values())
    assert not any(name in json.dumps(sent) for name in ("a-1", "claude-account", "codex-account", "example.com"))
    assert json.dumps(sent) in _out([client, "--database", path, "share"], env)
    if node := shutil.which("node"):  # every row is one the site takes
        script = f"import {{usable, usableMix}} from {str(ROOT / 'worker/community.js')!r}; const s = {json.dumps(sent)}; console.log(usable(s, Date.now()).length, usableMix(s, Date.now()).length)"
        assert _out([node, "--input-type=module", "-e", script], env).split() == [str(len(sent["estimates"])), str(len(sent["models"]))]
    key = tmp_path / ".config" / "subbench" / "machine.key"
    assert key.stat().st_mode & 0o777 == 0o600
    assert servers.logins[-1] == ("/submit", f"Bearer {key.read_text().strip()}")

    once()
    assert len(servers.pushed) == 1, "nothing changed"
    _out([client, "share", "off"], env)
    assert servers.pushed[-1] == {"schema_version": 1, "estimates": []}
    once()
    assert len(servers.pushed) == 2, "off, and the figures are gone from the site"
    assert "Sharing is off" in _out([client, "privacy"], env)
    _out([client, "--database", path, "share", "on"], env)
    # Out of its daily limit: the collector waits, and says until when.
    servers.answers["/submit"] = (429, b"full")
    said = once()
    assert "share failed: HTTP Error 429; waiting until" in said
    once()
    assert len(servers.pushed) == 3
    assert "waiting until" in subprocess.run([client, "--database", path, "doctor"], env=env, capture_output=True, text=True).stdout
    with sqlite3.connect(path) as db:
        until = datetime.fromisoformat(db.execute("SELECT value FROM meta WHERE key = 'share.next'").fetchone()[0].split(" ")[0])
        midnight = (datetime.now(timezone.utc) + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
        assert timedelta(seconds=-2) <= until - midnight <= timedelta(hours=1), "the limits start again at 00:00 UTC"
        db.execute("UPDATE meta SET value = '2026-01-01T00:00:00Z HTTP 503' WHERE key = 'share.next'")
    # When it accepts, it says when it wants the next one, and is not asked before.
    servers.answers["/submit"] = (200, b'{"accepted": 1, "next_after": 3600}')
    assert "weekly figure(s)" in once()
    with sqlite3.connect(path) as db:
        until = datetime.fromisoformat(db.execute("SELECT value FROM meta WHERE key = 'share.next'").fetchone()[0])
        assert 3500 < (until - datetime.now(timezone.utc)).total_seconds() <= 3600
        db.execute("UPDATE meta SET value = '2026-01-01 changed' WHERE key = 'share.sent'")
    once()
    assert len(servers.pushed) == 4


def test_machines_on_one_account_swap_spend_the_site_cannot_read(client, tmp_path, servers):
    env, path = {}, {}
    for name, account in (("a", "claude-account"), ("b", "claude-account"), ("c", "stranger")):
        home = tmp_path / name
        _login(home)
        (home / ".claude.json").write_text(json.dumps({"oauthAccount": {"accountUuid": account}}))
        env[name] = _env(home, SUBBENCH_SITE=servers.url, **{k: v for k, v in _meters(servers).items() if "PUSH" not in k})
        path[name] = home / "go.db"
        store.connect(path[name]).close()
    hour = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0) - timedelta(hours=5)
    with sqlite3.connect(path["b"]) as db:
        for i, usd in enumerate((1.5, 2.25)):
            db.execute("INSERT INTO usage_hourly VALUES ('claude', ?, 'claude-opus-5-6', 'claude-account', 1, 0, 0, 1, 0, 1, ?, '')",
                       ((hour + timedelta(hours=i)).isoformat(), usd))

    def once(name, *usage):
        answer = {"accepted": 0, "next_after": 3600, "peers": {"claude": {"count": 1, "usage": usage}}}
        servers.answers["/submit"] = (200, json.dumps(answer).encode())
        _out([client, "--database", path[name], "watch", "--once"], env[name])
        return servers.pushed[-1]

    assert "usage" not in once("b"), "nobody to read it yet"
    sent = once("b")
    sealed = sent["usage"]["claude"]
    assert len(base64.b64decode(sealed)) == 12 + 4096 + 16, "the size says nothing"
    assert b"opus" not in base64.b64decode(sealed) and "opus" not in json.dumps(sent)
    assert "for the 1 other machine(s) on this claude account" in _out([client, "--database", path["b"], "share"], env["b"])

    def peers(name):
        with sqlite3.connect(path[name]) as db:
            return db.execute("SELECT account_id, hour, model, cents FROM peer_usage ORDER BY hour").fetchall()

    own = once("a", sealed, "anVuaw==", sealed)
    assert own["accounts"]["claude"] == sent["accounts"]["claude"]
    first = int(hour.timestamp()) // 3600
    assert peers("a") == [("claude-account", first, "claude-opus-5-6", 150), ("claude-account", first + 1, "claude-opus-5-6", 225)]
    assert "1 other machine" in subprocess.run([client, "--database", path["a"], "doctor"], env=env["a"], capture_output=True, text=True).stdout
    assert once("c", sealed)["accounts"]["claude"] != sent["accounts"]["claude"]
    assert peers("c") == [], "another account cannot open it"


def test_an_owner_needs_no_token(client, tmp_path, servers):
    _login(tmp_path)
    env = _env(tmp_path, SUBBENCH_SITE=servers.url, **_meters(servers))
    env.pop("SUBBENCH_PUSH_TOKEN")
    assert "push: pushed" in _out([client, "watch", "--once"], env)
    key = (tmp_path / ".config" / "subbench" / "machine.key").read_text().strip()
    assert ("/ingest", f"Bearer {key}") in servers.logins
    # The Python client, while it is the fallback, is let in by the same key.
    (tmp_path / ".config" / "subbench" / "push.env").write_text("X=1\n")
    assert _out([sys.executable, "-c", "from subbench import config; import os; config.load(); print(os.environ['SUBBENCH_PUSH_TOKEN'])"], env).strip() == key
