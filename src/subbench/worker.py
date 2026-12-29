"""One collection pass in its own process, started by idle.py.

Between passes the parsed logs wait in a cache file beside the database, so a pass parses
only what the agents appended. The cache belongs to one run of the collector and one state
of the code: a restart reads the logs again, which is also when new prices take effect.
"""
from __future__ import annotations

import json
import os
import pickle
import sqlite3
import sys
import zlib
from pathlib import Path

from . import endpoints, entitlement, watcher
from .idle import flushed
from .logs import LogReader
from .store import connect


def _code_stamp() -> str:
    """Moves when the package's files do: a cache holds objects of the classes that wrote it."""
    try:
        with os.scandir(Path(__file__).parent) as entries:
            files = sorted((entry.name, entry.stat().st_mtime_ns) for entry in entries if entry.name.endswith(".py"))
    except OSError:
        files = []
    return f"{sys.version_info[:3]} {files}"


class ReaderCache:
    """What the log readers have read. Losing it costs a full read of the logs, never a figure."""

    def __init__(self, path: Path, run_id: str) -> None:
        self.path = path
        self.stamps: dict[str, dict[str, str]] = {}
        owner = f"{run_id} {_code_stamp()}"
        try:
            self.db = self._open()
            row = self.db.execute("SELECT owner FROM owner").fetchone()
            if row is not None and row[0] == owner:
                return
            self.db.close()
        except sqlite3.DatabaseError:
            pass
        path.unlink(missing_ok=True)
        self.db = self._open()
        with self.db:
            self.db.execute("INSERT INTO owner VALUES (?)", (owner,))

    def _open(self) -> sqlite3.Connection:
        # Created for its owner only: it names sessions and projects, as the logs do.
        os.close(os.open(self.path, os.O_CREAT | os.O_RDWR, 0o600))
        db = sqlite3.connect(self.path)
        db.execute("PRAGMA journal_mode = MEMORY")
        db.execute("PRAGMA synchronous = OFF")
        db.executescript("""CREATE TABLE IF NOT EXISTS owner (owner TEXT);
            CREATE TABLE IF NOT EXISTS parts (provider TEXT, name TEXT, stamp TEXT, data BLOB,
                                              PRIMARY KEY (provider, name));""")
        return db

    def load(self, provider: str) -> LogReader:
        reader = LogReader(provider)
        rows = self.db.execute("SELECT name, stamp, data FROM parts WHERE provider = ?", (provider,)).fetchall()
        if rows:
            reader.restore({name: pickle.loads(zlib.decompress(data)) for name, _, data in rows})
        self.stamps[provider] = {name: stamp for name, stamp, _ in rows}
        return reader

    def save(self, provider: str, reader: LogReader) -> None:
        """Write the pieces that moved."""
        old, parts = self.stamps[provider], reader.parts()
        with self.db:
            self.db.executemany("DELETE FROM parts WHERE provider = ? AND name = ?",
                                [(provider, name) for name in old.keys() - parts.keys()])
            self.db.executemany("INSERT OR REPLACE INTO parts VALUES (?, ?, ?, ?)", (
                (provider, name, stamp, zlib.compress(pickle.dumps(part, 5), 1))
                for name, (stamp, part) in parts.items() if old.get(name) != stamp))


# Clocks and answers that outlive a pass. The monotonic clock is the machine's, not the
# process's, so its times mean the same in the next worker.
_MEMORY = {"meter": entitlement._CLAUDE_METER, "profile": endpoints._PROFILE, "ccusage": watcher._CCUSAGE_CHECKS}


def main(arguments: list[str]) -> int:
    database, runner, run_id, due, refresh, memory_fd, answer_fd = arguments
    with os.fdopen(int(memory_fd), "rb") as pipe:
        memory = pipe.read()
    for name, values in (json.loads(memory) if memory else {}).items():
        _MEMORY[name].update(values)

    providers = due.split(",") if due else []
    db = connect(Path(database))
    cache = ReaderCache(Path(f"{database}.reader-cache"), run_id) if providers and runner == "native" else None
    if cache is not None:
        for provider in providers:
            watcher._READERS[provider] = cache.load(provider)
    run_pass = watcher.in_process_pass(db, targets=[watcher.WatchTarget(name) for name in providers],
                                       runner=runner, emit=flushed)
    ok, retries = run_pass(providers, False)
    if cache is not None:
        for provider in providers:
            cache.save(provider, watcher._READERS.pop(provider))
    if refresh == "1":
        run_pass([], True)

    head = " ".join(["ok" if ok else "failed", *(f"{name}={seconds}" for name, seconds in retries.items())])
    with os.fdopen(int(answer_fd), "wb") as pipe:
        pipe.write(head.encode() + b"\n" + json.dumps(_MEMORY).encode())
    return 0
