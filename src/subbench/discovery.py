"""Where the agents keep their logs and logins.

The idle collector imports this every day of its life and little else, so it stays free of
the parsers and of any import beyond os and pathlib. See idle.py.
"""
from __future__ import annotations

import os
from pathlib import Path


# ---------------------------------------------------------------------------- Codex

def codex_home() -> Path:
    raw = os.environ.get("CODEX_HOME", str(Path.home() / ".codex"))
    # CODEX_HOME may be a comma-separated list of homes; the active auth lives in the first.
    return Path(raw.split(",")[0].strip()).expanduser()


def auth_file() -> Path:
    return codex_home() / "auth.json"


def registry_file() -> Path:
    return codex_home() / "accounts" / "registry.json"


def homes() -> list[Path]:
    raw = os.environ.get("CODEX_HOME")
    if raw is not None:
        return [Path(part.strip()).expanduser() for part in raw.split(",") if part.strip()]
    return [Path.home() / ".codex"]


def sources() -> list[tuple[Path, Path]]:
    """(sessions dir, home) for every place Codex keeps rollouts."""
    found: list[tuple[Path, Path]] = []
    seen: set[Path] = set()
    for home in homes():
        usage = False
        for name in ("sessions", "archived_sessions"):
            path = home / name
            if path.is_dir():
                if path not in seen:
                    seen.add(path)
                    found.append((path, home))
                usage = True
        if not usage and home not in seen:
            seen.add(home)
            found.append((home, home))
    return found


def is_rollout(path: Path) -> bool:
    name = path.name
    return name.endswith(".jsonl") or name.endswith(".jsonl.zst")


def plain_path(path: Path) -> Path:
    return path.with_name(path.name[:-4]) if path.name.endswith(".jsonl.zst") else path


def _collect(directory: Path) -> list[Path]:
    files: list[Path] = []
    for root, _dirs, names in os.walk(directory):
        for name in names:
            path = Path(root) / name
            if is_rollout(path) and path.is_file():
                files.append(path)
    files.sort(key=lambda p: str(p))
    seen: set[Path] = set()
    kept = []
    for path in files:  # x.jsonl sorts before x.jsonl.zst, so the plain copy wins
        key = plain_path(path)
        if key not in seen:
            seen.add(key)
            kept.append(path)
    return kept


def codex_rollouts() -> list[tuple[Path, Path]]:
    """(sessions dir, file) for every rollout to read, in ccusage's order and precedence."""
    seen: set[tuple[Path, Path]] = set()
    out: list[tuple[Path, Path]] = []
    for directory, scope in sources():
        for path in _collect(directory):
            try:
                relative = path.relative_to(directory)
            except ValueError:
                relative = path
            key = (scope, plain_path(relative))
            if key not in seen:
                seen.add(key)
                out.append((directory, path))
    return out


# ---------------------------------------------------------------------------- OpenCode

def opencode_dir() -> Path:
    base = os.environ.get("XDG_DATA_HOME")
    root = Path(base).expanduser() if base else Path.home() / ".local" / "share"
    return root / "opencode"


def opencode_db() -> Path:
    return opencode_dir() / "opencode.db"


def opencode_paths() -> list[Path]:
    """The SQLite database and its WAL: either changing means OpenCode wrote usage."""
    db = opencode_db()
    return [path for path in (db, Path(str(db) + "-wal")) if path.is_file()]


# ---------------------------------------------------------------------------- Claude Code

def claude_bases() -> list[Path]:
    configured = os.environ.get("CLAUDE_CONFIG_DIR")
    if configured is not None and configured.strip():
        bases = []
        for part in configured.split(","):
            if not part.strip():
                continue
            path = Path(part.strip()).expanduser()
            if path.name == "projects" and path.is_dir():
                path = path.parent
            bases.append(path)
        return bases
    xdg = os.environ.get("XDG_CONFIG_HOME")
    config = Path(xdg).expanduser() if xdg else Path.home() / ".config"
    return [config / "claude", Path.home() / ".claude"]


def claude_roots() -> list[Path]:
    seen: list[Path] = []
    for base in claude_bases():
        if base not in seen:
            seen.append(base)
    return [base / "projects" for base in seen]


# ---------------------------------------------------------------------------- all of them

def discover(provider: str) -> list[Path]:
    if provider == "codex":
        return [path for _, path in codex_rollouts()] + opencode_paths()
    files: list[Path] = []
    seen: set[Path] = set()
    for root in claude_roots():
        if root.is_dir():
            for dirpath, _dirs, names in os.walk(root):
                for name in names:
                    if name.endswith(".jsonl"):
                        path = Path(dirpath) / name
                        if path.is_file() and path not in seen:
                            seen.add(path)
                            files.append(path)
    files.sort(key=lambda p: str(p))
    return files
