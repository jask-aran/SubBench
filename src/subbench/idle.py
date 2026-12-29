"""The collector while nothing is happening, which is nearly always.

`subbench watch` replaces itself with this process. It looks at file metadata and starts a
worker (worker.py) for each collection pass. The worker loads the parsers, the estimator
and the database, does the pass and exits, so the system takes all of its memory back.
Only what this module imports stays resident: keep it to os, sys, time and discovery.
"""
from __future__ import annotations

import os
import sys
import time

from .incremental import AuthFileDetector, LogChangeDetector

# Pushing is not collection. It runs on its own slow clock so a slow or unreachable
# server can never delay a quota reading, and a failure is reported without failing
# the cycle -- the local database remains the source of truth either way. A cycle with
# nothing pending costs one indexed query and sends no request.
PUSH_INTERVAL_SECONDS = 1800.0

# (providers to collect, whether to derive and push) -> (all succeeded, seconds until a
# provider's deferred meter may be read again)
RunPass = "Callable[[list[str], bool], tuple[bool, dict[str, float]]]"


def flushed(message: str) -> None:
    # Under systemd or launchd stdout is a pipe, which Python buffers in blocks, so the
    # service log stayed empty for hours unless each line is flushed.
    print(message, flush=True)


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime())


def loop(
    providers: list[str],
    *,
    run_pass: RunPass,
    interval_seconds: float,
    debounce_seconds: float,
    reconcile_seconds: float,
    once: bool = False,
    emit=flushed,
) -> int:
    """Watch local logs cheaply and collect only after changes or reconciliation."""
    if interval_seconds <= 0 or debounce_seconds < 0 or reconcile_seconds <= 0:
        raise ValueError("watch intervals must be positive")

    detectors = {provider: LogChangeDetector(provider) for provider in providers}
    auth_detectors = {provider: AuthFileDetector(provider) for provider in providers}
    pending_since: dict[str, float] = {}
    pending_debounce: dict[str, float] = {}
    last_collected = {provider: 0.0 for provider in providers}
    # None rather than now, so the first cycle derives instead of leaving the stored
    # measurements half an hour behind from the moment the collector starts. Not zero: the
    # clock counts from boot, so just after one every interval looks as if it has only begun.
    last_refreshed: float | None = None

    # Prime the auth detectors so a switch at runtime is reported as a change,
    # without treating the initial on-disk state as one.
    for provider in providers:
        auth_detectors[provider].scan()

    while True:
        now = time.monotonic()
        due: list[str] = []
        for provider in providers:
            if detectors[provider].scan():
                pending_since.setdefault(provider, now)
                pending_debounce[provider] = debounce_seconds
            if auth_detectors[provider].scan():
                # codex-auth switch observed: capture immediately, regardless of log activity.
                pending_since[provider] = now
                pending_debounce[provider] = 0.0
                emit(f"{_now()} {provider}: active-account change detected, reconciling")

            debounce = pending_debounce.get(provider, debounce_seconds)
            due_to_change = provider in pending_since and now - pending_since[provider] >= debounce
            due_to_reconcile = now - last_collected[provider] >= reconcile_seconds
            if once or due_to_change or due_to_reconcile:
                due.append(provider)

        refresh = last_refreshed is None or now - last_refreshed >= PUSH_INTERVAL_SECONDS
        ok = True
        if due or refresh:
            ok, retries = run_pass(due, refresh)
            for provider in due:
                last_collected[provider] = now
                pending_since.pop(provider, None)
                pending_debounce.pop(provider, None)
                if provider in retries:
                    pending_since[provider] = now
                    pending_debounce[provider] = retries[provider]
            if refresh:
                last_refreshed = now

        if once:
            return 0 if ok else 1
        try:
            time.sleep(interval_seconds)
        except KeyboardInterrupt:
            return 0


def self_command(*arguments: str) -> list[str]:
    """This program again: the single-file executable, or the package under this Python."""
    if getattr(sys, "frozen", False):
        return [sys.executable, *arguments]
    # -P: a folder named subbench in the current directory must not stand in for the package.
    return [sys.executable, "-P", "-m", "subbench", *arguments]


class WorkerFailed(RuntimeError):
    """A worker ended without an answer."""


def worker_pass(database: str, runner: str) -> RunPass:
    """Run each pass in a worker. What it must remember for the next one (when a meter may be
    read again, say) comes back through a pipe and is handed on unread."""
    run_id = f"{os.getpid()}-{time.time_ns()}"
    memory = b""

    def run(due: list[str], refresh: bool) -> tuple[bool, dict[str, float]]:
        nonlocal memory
        memory_read, memory_write = os.pipe()
        answer_read, answer_write = os.pipe()
        for descriptor in (memory_read, answer_write):
            os.set_inheritable(descriptor, True)
        command = self_command("_pass", database, runner, run_id, ",".join(due), str(int(refresh)),
                               str(memory_read), str(answer_write))
        try:
            pid = os.posix_spawn(command[0], command, os.environ)
        finally:
            os.close(memory_read)
            os.close(answer_write)
        try:
            with os.fdopen(memory_write, "wb") as pipe:
                pipe.write(memory)
        except BrokenPipeError:
            pass  # the worker died early; its exit status says so below
        with os.fdopen(answer_read, "rb") as pipe:
            answer = pipe.read()
        code = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
        if code or not answer:
            raise WorkerFailed(f"collection worker ended with status {code}")
        head, _, memory = answer.partition(b"\n")
        ok, *retries = head.decode().split()
        return ok == "ok", {name: float(value) for name, _, value in (item.partition("=") for item in retries)}

    return run


def start(database: str, runner: str, interval: float, debounce: float, reconcile: float, providers: list[str]) -> None:
    """Become the idle process. Replacing this one drops everything it has imported."""
    if interval <= 0 or debounce < 0 or reconcile <= 0:
        raise ValueError("watch intervals must be positive")
    sys.stdout.flush()
    sys.stderr.flush()
    command = self_command("_idle", os.path.abspath(database), runner, str(interval), str(debounce), str(reconcile),
                           ",".join(providers))
    os.execv(command[0], command)


def main(arguments: list[str]) -> int:
    database, runner, interval, debounce, reconcile, providers = arguments
    try:
        return loop(providers.split(","), run_pass=worker_pass(database, runner), interval_seconds=float(interval),
                    debounce_seconds=float(debounce), reconcile_seconds=float(reconcile))
    except KeyboardInterrupt:
        return 0
    except WorkerFailed as error:
        # Ending lets systemd or launchd start again from a clean state, half a minute later.
        flushed(f"{_now()} {error}")
        return 1
