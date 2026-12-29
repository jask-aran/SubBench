from __future__ import annotations

from pathlib import Path

from .discovery import auth_file, registry_file
from .discovery import discover as discover_logs


class LogChangeDetector:
    """Detect appended or replaced local agent logs without parsing their schemas."""

    def __init__(self, provider: str) -> None:
        self.provider = provider
        self._state: dict[Path, tuple[int, int]] = {}
        self._initialised = False

    def scan(self) -> bool:
        current: dict[Path, tuple[int, int]] = {}
        for path in discover_logs(self.provider):
            try:
                stat = path.stat()
            except OSError:
                continue
            current[path] = (stat.st_size, stat.st_mtime_ns)

        if not self._initialised:
            self._state = current
            self._initialised = True
            return True  # establish a reconciled baseline on startup

        changed = current.keys() != self._state.keys()
        if not changed:
            changed = any(current[path] != self._state[path] for path in current)
        self._state = current
        return changed


class AuthFileDetector:
    """Detect that the active Codex account may have changed by watching auth.json/registry.json mtime.

    A switch via `codex-auth switch` rewrites both files; we only need their mtime.
    The first scan establishes a baseline (returns False) so that an account already
    active at startup does not masquerade as a switch.
    """

    def __init__(self, provider: str) -> None:
        self.provider = provider
        self._stamp: tuple[int, int] | None = None
        self._initialised = False

    def scan(self) -> bool:
        if self.provider != "codex":
            return False
        paths = [auth_file(), registry_file()]
        size = 0
        latest = 0
        for path in paths:
            try:
                stat = path.stat()
            except OSError:
                continue
            size += stat.st_size
            latest = max(latest, stat.st_mtime_ns)
        current = (size, latest)
        if not self._initialised:
            self._stamp = current
            self._initialised = True
            return False
        changed = current != self._stamp
        self._stamp = current
        return changed
