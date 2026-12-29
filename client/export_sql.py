"""Write the collector's SQL to client/store/sql, so both clients run the same statements.

    python client/export_sql.py          # after a change to subbench/store.py
"""
from pathlib import Path

from subbench import store


def statements() -> dict[str, str]:
    captured: list[str] = []

    class Recorder:
        """Collects what a store function executes, without a database."""

        def execute(self, sql, *_):
            captured.append(sql)
            return []

    original = store.refresh_priced_points
    store.refresh_priced_points = lambda db: None
    try:
        store.model_mix(Recorder())
    finally:
        store.refresh_priced_points = original
    return {"schema.sql": store.SCHEMA, "unpriced_table.sql": store._UNPRICED_TABLE_SQL,
            "unpriced_ids.sql": store._UNPRICED_IDS_SQL, "covering_table.sql": store._COVERING_TABLE_SQL,
            "covering.sql": store._COVERING_SQL, "price_unpriced.sql": store._PRICE_UNPRICED_SQL, "model_mix.sql": captured[0]}


if __name__ == "__main__":
    for name, text in statements().items():
        (Path(__file__).parent / "store" / "sql" / name).write_text(text)
