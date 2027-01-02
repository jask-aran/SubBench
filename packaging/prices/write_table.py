"""Write client/usage/data/prices.json from dump_pricing's output.

From a checkout of ryoppippi/ccusage at the version to match, in rust/, with SUBBENCH as this repository:

    curl -sSfLo /tmp/litellm.json "$(python3 -c "import json;print(json.load(open('../flake.lock'))['nodes']['litellm']['locked']['url'])")"
    cp $SUBBENCH/packaging/prices/dump_pricing.rs crates/ccusage/examples/
    # add to `impl Pricing` in crates/ccusage-core/src/pricing.rs:
    #   pub fn long_context_threshold_tokens(&self) -> Option<u64> { self.long_context_threshold }
    #   pub fn cache_create_rate_above(&self) -> Option<f64> { self.cache_create_above_200k }
    python3 $SUBBENCH/packaging/prices/model_names.py /tmp/litellm.json crates/ccusage-pricing-snapshots/src/models-dev-pricing.json > /tmp/models.txt
    CCUSAGE_PRICING_JSON_PATH=/tmp/litellm.json cargo run --release -q -p ccusage --example dump_pricing < /tmp/models.txt > /tmp/resolved.json
    python3 $SUBBENCH/packaging/prices/write_table.py /tmp/resolved.json "$(git rev-parse HEAD)"
"""
import json
import sys
from pathlib import Path

resolved, revision = json.load(open(sys.argv[1])), sys.argv[2]
models = {name: {k: v for k, v in rate.items() if v is not None} for name, rate in sorted(resolved.items())}
target = Path(__file__).resolve().parents[2] / "client" / "usage" / "data" / "prices.json"
target.write_text(json.dumps({"source": f"ccusage {revision[:12]} PricingMap::load_embedded()", "models": models},
                             sort_keys=True, separators=(",", ":")))
print(f"{len(models)} models -> {target}")
