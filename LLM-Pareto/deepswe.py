#!/usr/bin/env python3
"""Collect the DeepSWE leaderboard that Datacurve publishes as JSON. Uses only the Python standard library."""

from __future__ import annotations

import json
import sys
import urllib.error
import urllib.request
from typing import Any

URL = "https://deepswe.datacurve.ai/artifacts/v1.1/leaderboard-live.json"
FIELDS = {
    "p1": "pass_at_1", "p4": "pass_at_4", "cost": "mean_cost_usd", "dur": "mean_duration_seconds",
    "outTok": "mean_output_tokens", "inTok": "mean_input_tokens", "steps": "mean_agent_steps",
}
EFFORTS = ("low", "medium", "high", "xhigh", "max")


class ExtractionError(RuntimeError):
    """Raised when the leaderboard cannot be fetched or has another shape."""


def extract_leaderboard(document: Any) -> dict[str, Any]:
    try:
        rows = [
            {"model": row["model"], "effort": row["reasoning_effort"] or "default", **{key: row[field] for key, field in FIELDS.items()}}
            for row in document["rows"]
        ]
        # Datacurve adds models seldom, so the date of the results is theirs and not that of the collection.
        generated_at = document["generated_at"]
    except (KeyError, TypeError) as exc:
        raise ExtractionError(f"The leaderboard has another shape: {exc!r}") from exc
    for row in rows:
        if not all(isinstance(row[key], (int, float)) and 0 <= row[key] <= 1 for key in ("p1", "p4")):
            raise ExtractionError(f"{row['model']} ({row['effort']}): a pass rate is not between 0 and 1")
    rows.sort(key=lambda row: (row["model"], EFFORTS.index(row["effort"]) if row["effort"] in EFFORTS else 2))
    return {"source": URL, "generated_at": generated_at, "results": rows}


def main() -> int:
    try:
        with urllib.request.urlopen(urllib.request.Request(URL, headers={"User-Agent": "Mozilla/5.0"}), timeout=30) as response:
            print(json.dumps(extract_leaderboard(json.load(response)), indent=1))
    except (ExtractionError, urllib.error.URLError, TimeoutError, ValueError) as exc:
        print(f"DeepSWE: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
