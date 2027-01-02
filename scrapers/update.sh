#!/usr/bin/env bash
# Refresh DeepSWE, FrontierCode and CodeBench. Each source stands alone: one that fails, or that suddenly has less than
# half its rows, keeps its last good file while the others refresh. The names of those that failed go to $FAILED_SOURCES,
# a file, when it is set.
set -uo pipefail
cd "$(dirname "$0")"

refresh() { # refresh NAME FILE COMMAND...
  local name=$1 file=$2; shift 2
  if "$@" > "$file.new" && python3 - "$file" "$file.new" <<'PY'
import json, sys
def rows(path):
    data = json.load(open(path))
    return len(data["data"]["results"] if "data" in data else data["results"])
new = rows(sys.argv[2])
try: old = rows(sys.argv[1])
except (OSError, ValueError, KeyError, TypeError): old = 0
print(f"{new} rows, {old} before", file=sys.stderr)
sys.exit(new == 0 or new < old / 2)
PY
  then mv "$file.new" "$file"; echo "Refreshed $name"
  else
    rm -f "$file.new"
    echo "::error::$name was not refreshed; its last good data stays"
    if [ -n "${FAILED_SOURCES:-}" ]; then echo "$name" >> "$FAILED_SOURCES"; fi
  fi
}

refresh DeepSWE leaderboard.json uv run --locked python deepswe.py
refresh FrontierCode frontiercode-data.json uv run --locked python frontier_code.py --all-efforts --compact
refresh CodeBench codebench-data.json uv run --locked python codebench.py
