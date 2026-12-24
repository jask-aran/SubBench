"""Read OpenAI (ChatGPT/Codex) usage that OpenCode recorded on this machine.

OpenCode stores its sessions in a SQLite database under the XDG data directory. The
OpenAI provider is normally authenticated with the same ChatGPT login the Codex CLI uses,
so those replies spend the same Codex quota, but OpenCode writes neither a Codex rollout
nor a Claude transcript. This reader brings that spend into the built-in Codex usage
report, where it is priced and paired with Codex entitlement readings like any other
local Codex usage.

Only OAuth credentials for the ``openai`` integration are read. Those credentials carry
the ChatGPT account id in their metadata, so each message is attributed to the account
that actually spent the quota; API-key or other-provider sessions are not Codex
entitlement usage. Claude through OpenCode already writes a normal Claude Code transcript
and is therefore deliberately not read here, which would count it twice.

The database is opened read-only. No message text is selected: only the message id, UTC
timestamp, model, token counts, credential id and the ChatGPT account id from the
credential table. Message timestamps give the usage report the same timing as Codex's
own rollouts, so the hourly table and quota-window pairing see the same period.
"""
from __future__ import annotations

import json
import os
import sqlite3
from bisect import bisect_right
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from . import codex_logs

_OPENAI = "openai"


def data_dir() -> Path:
    base = os.environ.get("XDG_DATA_HOME")
    root = Path(base).expanduser() if base else Path.home() / ".local" / "share"
    return root / "opencode"


def db_path() -> Path:
    return data_dir() / "opencode.db"


def change_paths() -> list[Path]:
    """The SQLite database and its WAL: either changing means OpenCode wrote usage."""
    db = db_path()
    return [path for path in (db, Path(str(db) + "-wal")) if path.is_file()]


def discover() -> list[Path]:
    return change_paths()


def _stamp() -> tuple[tuple[int, int, int], ...]:
    stamp = []
    for path in (db_path(), Path(str(db_path()) + "-wal")):
        try:
            stat = path.stat()
        except OSError:
            continue
        stamp.append((stat.st_ino, stat.st_size, stat.st_mtime_ns))
    return tuple(stamp)


def _int(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0
    if isinstance(value, float) and not value.is_integer():
        return 0
    return max(0, int(value))


def _credential_accounts(con: sqlite3.Connection) -> dict[str, str]:
    """OpenAI OAuth credential id -> ChatGPT account id."""
    try:
        rows = con.execute("SELECT id, value FROM credential WHERE integration_id = ?", (_OPENAI,))
    except sqlite3.Error:
        return {}
    accounts: dict[str, str] = {}
    for credential_id, raw in rows:
        if not isinstance(credential_id, str) or not credential_id:
            continue
        try:
            value = json.loads(raw) if isinstance(raw, str) else raw
        except (TypeError, ValueError):
            continue
        if not isinstance(value, dict) or value.get("type") != "oauth":
            continue
        metadata = value.get("metadata")
        if not isinstance(metadata, dict):
            continue
        account_id = metadata.get("accountID") or metadata.get("accountId") or metadata.get("account_id")
        if isinstance(account_id, str) and account_id.strip():
            accounts[credential_id] = account_id.strip()
    return accounts


@dataclass(frozen=True)
class _Row:
    message_id: str
    ms: int
    model: str
    usage: codex_logs.Usage


def _rows(con: sqlite3.Connection, allowed: set[str], *, table: str) -> list[_Row]:
    """Read token-bearing OpenAI assistant messages from one OpenCode message table."""
    if not allowed:
        return []
    placeholders = ",".join("?" for _ in allowed)
    try:
        cursor = con.execute(
            f"""SELECT id,
                       json_extract(data, '$.model.id') AS model,
                       json_extract(data, '$.time.created') AS created,
                       json_extract(data, '$.time.completed') AS completed,
                       time_created AS row_created,
                       json_extract(data, '$.tokens.input') AS input,
                       json_extract(data, '$.tokens.output') AS output,
                       json_extract(data, '$.tokens.reasoning') AS reasoning,
                       json_extract(data, '$.tokens.cache.read') AS cache_read,
                       json_extract(data, '$.tokens.cache.write') AS cache_write
                  FROM {table}
                 WHERE json_extract(data, '$.model.providerID') = 'openai'
                   AND json_extract(data, '$.credentialID') IN ({placeholders})
                   AND json_extract(data, '$.tokens') IS NOT NULL""",
            sorted(allowed),
        )
    except sqlite3.Error:
        return []
    rows: list[_Row] = []
    for item in cursor:
        model = item["model"]
        message_id = item["id"]
        if not isinstance(model, str) or not model.strip() or not isinstance(message_id, str):
            continue
        inp = _int(item["input"])
        out = _int(item["output"])
        reasoning = _int(item["reasoning"])
        cache_read = _int(item["cache_read"])
        cache_write = _int(item["cache_write"])
        if not any((inp, out, reasoning, cache_read, cache_write)):
            continue
        ms = item["completed"] if isinstance(item["completed"], int) and item["completed"] > 0 else (
            item["created"] if isinstance(item["created"], int) and item["created"] > 0 else item["row_created"])
        if not isinstance(ms, int) or ms <= 0:
            continue
        # OpenCode's `tokens.output` is the visible output; reasoning is reported beside it.
        # Codex (and its API price) counts output as visible plus reasoning, while keeping
        # reasoning as a subset for the report. `input` is the uncached prompt; the cache
        # read and write classes sit beside it.
        billed_input = inp + cache_read + cache_write
        billed_output = out + reasoning
        usage = (billed_input, cache_read, cache_write, billed_output, reasoning,
                 billed_input + billed_output)
        rows.append(_Row(message_id, ms, model.strip(), usage))
    return rows


class OpenCodeReader:
    """Cached reader for OpenCode's OpenAI usage, refreshed only when its database changes."""

    def __init__(self) -> None:
        self._signature: tuple[Any, ...] | None = None
        self._events: list[codex_logs.Counted] = []

    def events(self, account_id: str | None = None) -> list[codex_logs.Counted]:
        stamp = (_stamp(), db_path().exists(), account_id)
        if stamp == self._signature:
            return [codex_logs.Counted(self._copy(item.event), item.ms) for item in self._events]
        self._signature = stamp
        if not db_path().is_file():
            self._events = []
            return []
        con: sqlite3.Connection | None = None
        try:
            con = sqlite3.connect(f"{db_path().as_uri()}?mode=ro", uri=True, timeout=1.0)
            con.row_factory = sqlite3.Row
            con.execute("PRAGMA busy_timeout = 1000")
            accounts = _credential_accounts(con)
            allowed = {
                credential_id for credential_id, owner in accounts.items()
                if account_id is None or owner == account_id
            }
            found = _rows(con, allowed, table="session_message")
        except sqlite3.Error:
            return []
        finally:
            if con is not None:
                con.close()
        found.sort(key=lambda row: (row.ms, row.message_id))
        self._events = [
            codex_logs.Counted(
                codex_logs.Event(None, codex_logs.format_ms(row.ms), row.model, row.usage, False, None),
                row.ms,
            )
            for row in found
        ]
        return [codex_logs.Counted(self._copy(item.event), item.ms) for item in self._events]

    @staticmethod
    def _copy(event: codex_logs.Event) -> codex_logs.Event:
        return codex_logs.Event(event.response_id, event.timestamp, event.model, event.usage,
                                event.fallback, event.tier)


def _snapshot_ms(text: Any) -> int | None:
    if not isinstance(text, str) or not text.strip():
        return None
    try:
        moment = datetime.fromisoformat(text.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return int(round(moment.timestamp() * 1000))


def historical_adjustments(
    db: sqlite3.Connection,
    events: list[codex_logs.Counted],
    prices: Any,
    *,
    account_id: str | None,
    cutover_at: str,
    tier: str | None = None,
) -> list[dict[str, Any]]:
    """OpenCode spend that already happened before each Codex reading before cutover.

    The Codex report has always assigned spend to the days inside a reset window. These
    rows add the OpenCode portion for readings collected before OpenCode entered the
    Codex import, restricted to events at or before the reading's ``observed_at`` and
    inside the same reset window. A reading after cutover gets the spend through its own
    import and is not adjusted.
    """
    if not events:
        return []
    tier = codex_logs.config_tier() if tier is None else tier
    by_day: dict[str, list[tuple[int, float]]] = {}
    for item in events:
        cost = codex_logs.event_cost(item.event, prices, tier=tier)
        if cost <= 0:
            continue
        day = datetime.fromtimestamp(item.ms / 1000, tz=timezone.utc).astimezone().date().isoformat()
        by_day.setdefault(day, []).append((item.ms, cost))
    prefixes: dict[str, tuple[list[int], list[float]]] = {}
    for day, items in by_day.items():
        items.sort()
        times: list[int] = []
        cumulative: list[float] = []
        total = 0.0
        for ms, cost in items:
            times.append(ms)
            total += cost
            cumulative.append(total)
        prefixes[day] = (times, cumulative)

    snapshots = db.execute(
        """SELECT observed_at, window, resets_at, duration_minutes,
                  DATE(resets_at, '-' || COALESCE(
                      duration_minutes,
                      CASE window WHEN 'five_hour' THEN 300 ELSE 10080 END
                  ) || ' minutes') AS start_date,
                  DATE(resets_at) AS end_date
             FROM entitlement_snapshots
            WHERE provider = 'codex' AND account_id IS ? AND observed_at < ?
            ORDER BY observed_at""",
        (account_id, cutover_at),
    ).fetchall()
    out: list[dict[str, Any]] = []
    for snapshot in snapshots:
        observed_at = str(snapshot["observed_at"])
        observed_ms = _snapshot_ms(observed_at)
        if observed_ms is None:
            continue
        start_date, end_date = snapshot["start_date"], snapshot["end_date"]
        total = 0.0
        for day, (times, cumulative) in prefixes.items():
            if start_date is not None and day < str(start_date):
                continue
            if end_date is not None and day > str(end_date):
                continue
            position = bisect_right(times, observed_ms)
            if position:
                total += cumulative[position - 1]
        if total > 0:
            out.append({
                "provider": "codex",
                "account_key": account_id or "",
                "window": str(snapshot["window"]),
                "observed_at": observed_at,
                "cost_usd": total,
                "reason": "opencode-openai",
            })
    return out


def attribute_history(
    db: sqlite3.Connection,
    events: list[codex_logs.Counted],
    prices: Any,
    *,
    account_id: str | None,
    cutover_at: str,
) -> int:
    """Apply OpenCode's pre-collection spend once, before the first OpenCode import."""
    if not events:
        return 0
    key = f"opencode.codex.cutover.{account_id or ''}"
    if db.execute("SELECT 1 FROM meta WHERE key = ?", (key,)).fetchone() is not None:
        return 0
    from .store import apply_usage_adjustments

    rows = historical_adjustments(db, events, prices, account_id=account_id, cutover_at=cutover_at)
    changed = apply_usage_adjustments(db, rows)
    with db:
        db.execute(
            "INSERT INTO meta (key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, cutover_at),
        )
    return changed
