#!/usr/bin/env python3
"""Scrape the CodeBench leaderboard that xAI publishes at grok.com/evals.

The page renders its results as one HTML table, so the table is the source. Uses only the Python standard library.
"""

from __future__ import annotations

import json
import re
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from html.parser import HTMLParser
from typing import Any

PAGE_URL = "https://grok.com/evals"
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36"
)
COLUMNS = ("model", "score", "cost", "tokens", "steps")
# Fewer rows than this is a page that did not render, not a short leaderboard.
FEWEST_ROWS = 20
# The page's words for an effort level, longest first, and the names this repo uses.
EFFORTS = {"Extra High": "xhigh", "Minimal": "minimal", "Medium": "medium", "High": "high", "None": "none", "Low": "low", "Max": "max"}


class ExtractionError(RuntimeError):
    """Raised when the page cannot be fetched or no longer has the expected table."""


class _ResultsTable(HTMLParser):
    """The cells of the table labelled "CodeBench <version> results"."""

    def __init__(self) -> None:
        super().__init__()
        self.version: str | None = None
        self.rows: list[list[str]] = []
        self._inside = False
        self._cell = False

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == "table":
            match = re.fullmatch(r"CodeBench (\S+) results", dict(attrs).get("aria-label") or "")
            if match and not self.rows:
                self.version, self._inside = match[1], True
        elif self._inside and tag == "tr":
            self.rows.append([])
        elif self._inside and tag in {"td", "th"} and self.rows:
            self.rows[-1].append("")
            self._cell = True

    def handle_endtag(self, tag: str) -> None:
        if tag == "table":
            self._inside = False
        elif tag in {"td", "th"}:
            self._cell = False

    def handle_data(self, data: str) -> None:
        if self._inside and self._cell:
            self.rows[-1][-1] += data


def fetch_page(url: str = PAGE_URL, timeout: float = 30.0) -> str:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "text/html"})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.read().decode("utf-8")
    except (urllib.error.URLError, TimeoutError, UnicodeDecodeError) as exc:
        raise ExtractionError(f"Failed to load {url}: {exc}") from exc


def split_effort(name: str) -> tuple[str, str | None]:
    """ "Opus 5.6 Extra High" -> ("Opus 5.6", "xhigh"). A model without levels has None."""
    for words, effort in EFFORTS.items():
        if name.endswith(" " + words):
            return name[: -len(words) - 1].strip(), effort
    return name, None


def _number(text: str, pattern: str, name: str) -> float:
    match = re.fullmatch(pattern, text.strip())
    if not match:
        raise ExtractionError(f"{name}: unexpected value {text!r}")
    return float(match[1].replace(",", ""))


def extract_leaderboard(page: str, collected_at: str | None = None) -> dict[str, Any]:
    table = _ResultsTable()
    table.feed(page)
    if not table.rows:
        raise ExtractionError(f"No CodeBench results table in {PAGE_URL}")
    header = [cell.lower() for cell in table.rows[0]]
    if len(header) != 6 or not all(word in cell for word, cell in zip(COLUMNS, header[1:])):
        raise ExtractionError(f"Unexpected columns: {table.rows[0]}")
    results, seen = [], set()
    for cells in table.rows[1:]:
        if len(cells) != 6:
            raise ExtractionError(f"Unexpected row: {cells}")
        name = " ".join(cells[1].split())
        if not name or name in seen:
            raise ExtractionError(f"Missing or repeated model name: {name!r}")
        seen.add(name)
        model, effort = split_effort(name)
        score = _number(cells[2], r"([\d.]+)%", name)
        if score > 100:
            raise ExtractionError(f"{name}: score over 100%")
        results.append({
            "model": model,
            "reasoning_effort": effort,
            "score_percent": score,
            "cost_per_task_usd": _number(cells[3], r"\$([\d.,]+)", name),
            "output_tokens_per_task": int(_number(cells[4], r"([\d,]+)", name)),
            "steps_per_task": int(_number(cells[5], r"([\d,]+)", name)),
        })
    if len(results) < FEWEST_ROWS:
        raise ExtractionError(f"Only {len(results)} rows")
    return {
        "source": PAGE_URL,
        "version": table.version,
        "collected_at": collected_at or datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "results": results,
    }


def main() -> int:
    try:
        document = extract_leaderboard(fetch_page())
    except ExtractionError as exc:
        print(f"CodeBench: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(document, ensure_ascii=False, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
