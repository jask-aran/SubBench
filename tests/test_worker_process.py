"""The idle process and its workers, run for real: `subbench watch` as a service runs it."""
from __future__ import annotations

import json
import os
import signal
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

import pytest

from subbench import idle, logs, worker
from subbench.prices import Prices, _bundled


def _reply(number: int) -> str:
    return json.dumps({
        "type": "assistant", "timestamp": f"2026-11-02T14:{number:02d}:00Z", "requestId": f"r{number}",
        "sessionId": "s", "version": "2.0.0", "message": {
            "id": f"msg_{number}", "model": "claude-sonnet-4-5",
            "usage": {"input_tokens": 100, "output_tokens": 10}}}, separators=(",", ":")) + "\n"


def _log(home: Path) -> Path:
    path = home / ".claude" / "projects" / "p" / "s.jsonl"
    path.parent.mkdir(parents=True)
    path.write_text(_reply(1))
    return path


@pytest.mark.parametrize("provider", ["claude", "codex"])
def test_a_cached_reader_continues_where_the_last_one_stopped(tmp_path, monkeypatch, provider):
    monkeypatch.setenv("HOME", str(tmp_path))
    for name in ("CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME"):
        monkeypatch.delenv(name, raising=False)

    def usage(number):
        if provider == "claude":
            return _reply(number)
        return json.dumps({"timestamp": f"2026-11-02T14:{number:02d}:00Z", "type": "event_msg", "payload": {
            "type": "token_count", "info": {"total_token_usage": {"input_tokens": 100 * number, "output_tokens": 10 * number}}}},
            separators=(",", ":")) + "\n"

    path = tmp_path / (".claude/projects/p/s.jsonl" if provider == "claude" else ".codex/sessions/2026/r.jsonl")
    path.parent.mkdir(parents=True)
    path.write_text(usage(1))

    def one_pass():
        cache = worker.ReaderCache(tmp_path / "cache", "run")
        reader = cache.load(provider)
        reader.prices = reader.prices or Prices(_bundled())
        started_from = sum(state.offset for state in (reader._codex or reader)._files.values())
        report = reader.daily()
        reader.hourly()
        cache.save(provider, reader)
        cache.db.close()
        return started_from, report

    assert one_pass()[0] == 0
    read = path.stat().st_size
    with path.open("a") as handle:
        handle.write(usage(2))
    started_from, report = one_pass()
    assert started_from == read
    assert report == logs.LogReader(provider, Prices(_bundled())).daily()
    assert report["totals"]["inputTokens"] == 200
    assert (tmp_path / "cache").stat().st_mode & 0o077 == 0


def test_another_run_or_a_damaged_file_starts_the_cache_again(tmp_path):
    path = tmp_path / "cache"

    def parts(run):
        cache = worker.ReaderCache(path, run)
        rows = cache.db.execute("SELECT COUNT(*) FROM parts").fetchone()[0]
        with cache.db:
            cache.db.execute("INSERT OR REPLACE INTO parts VALUES ('claude', 'x', '', x'')")
        cache.db.close()
        return rows

    assert [parts("a"), parts("a"), parts("b")] == [0, 1, 0]
    path.write_bytes(b"not a database" * 100)
    assert parts("b") == 0


def test_the_idle_process_never_loads_the_heavy_modules():
    code = "import sys, subbench.idle; print(*sorted(m for m in sys.modules if m.startswith('subbench') or m in " \
           "('numpy', 'sqlite3', 'json', 'dataclasses', 'typing', 'subprocess', 'argparse')))"
    loaded = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=True).stdout.split()
    assert loaded == ["subbench", "subbench.discovery", "subbench.idle", "subbench.incremental"]


def test_what_a_worker_remembers_reaches_the_next_one(tmp_path, monkeypatch):
    monkeypatch.setattr(idle, "self_command", lambda *a: [sys.executable, "-c", (
        "import os, sys\nm, a = map(int, sys.argv[-2:])\nseen = os.fdopen(m, 'rb').read()\n"
        "os.write(a, b'failed claude=12.5\\n' + seen + b'x')\n"
        "sys.exit(3 if len(seen) == 2 else 0)"), *a])
    run = idle.worker_pass(str(tmp_path / "db"), "native")
    assert run(["claude"], False) == (False, {"claude": 12.5})
    run([], True)
    with pytest.raises(idle.WorkerFailed, match="status 3"):  # only reached if two passes were remembered
        run([], True)


@pytest.mark.skipif(not Path("/proc/self/status").exists(), reason="reads /proc")
def test_the_service_collects_through_workers_and_stays_small(tmp_path):
    log = _log(tmp_path)
    database = tmp_path / "data" / "db.sqlite3"
    # No login exists under this home, and no request may leave: the meters fail, the usage is read.
    env = {k: v for k, v in os.environ.items() if not k.startswith(("SUBBENCH", "CLAUDE", "CODEX", "XDG"))}
    env.update(HOME=str(tmp_path), SUBBENCH_OFFLINE="1", SUBBENCH_CCUSAGE="off")
    process = subprocess.Popen(
        [sys.executable, "-m", "subbench", "--database", str(database), "watch", "--provider", "claude",
         "--interval", "0.1", "--debounce", "0"], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)

    def tokens(expected):
        deadline = time.time() + 30
        found = None
        while time.time() < deadline and process.poll() is None and found != expected:
            time.sleep(0.1)
            try:
                with sqlite3.connect(database, timeout=5) as db:
                    found = db.execute("SELECT SUM(input_tokens) FROM usage_hourly").fetchone()[0]
            except sqlite3.OperationalError:
                pass
        return found

    try:
        assert tokens(100) == 100
        with log.open("a") as handle:
            handle.write(_reply(2))
        assert tokens(200) == 200
        time.sleep(0.5)
        command = Path(f"/proc/{process.pid}/cmdline").read_bytes().split(b"\0")
        assert b"_idle" in command
        resident = next(line for line in Path(f"/proc/{process.pid}/status").read_text().splitlines() if "VmRSS" in line)
        assert int(resident.split()[1]) < 24 * 1024
    finally:
        process.terminate()
        output = process.communicate(timeout=30)[0].decode()
    assert process.returncode == -signal.SIGTERM, output
