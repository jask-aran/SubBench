from __future__ import annotations

import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

import archive


def models(at: str, *entries: dict) -> tuple[dict, dict]:
    return {"type": "models"}, {"schema_version": 2, "collected_at": at, "data": {"models": list(entries)}}


def model(slug: str, **extra) -> dict:
    return {"slug": slug, "source": {"name": slug * 40, "a/b~c": [1, 2, {"x": 1}]}, "speed": 10.0, **extra}


class DifferenceTest(unittest.TestCase):
    def test_a_difference_gives_the_new_value_exactly(self) -> None:
        pairs = [
            ({"a": 1}, {"a": 1.0}), ({"a": 1}, {"a": True}), ({"a": None}, {}), ({}, {"a": None}),
            ({"a/b": {"~": 1}}, {"a/b": {"~": 2}}), ({"a": [1, 2]}, {"a": [1, 2, 3]}), ({"a": [{"b": 1}, 2]}, {"a": [{"c": 1}, 2]}),
            ({"a": {"b": 1}}, {"a": [1]}), ({"a": {"b": 1}}, {"a": {}}),
        ]
        for old, new in pairs:
            changed, removed = archive.difference(old, new)
            self.assertTrue(changed or removed)
            self.assertEqual(archive.canonical_json(archive.apply_difference(json.loads(json.dumps(old)), changed, removed)), archive.canonical_json(new))
        self.assertEqual(archive.difference(model("a"), model("a")), ({}, []))


class ArchiveTest(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.data = Path(directory.name)

    def written(self, run: archive.PersistedRun) -> list[dict]:
        return json.loads(run.path.read_text())["response"]["data"]["models"]

    def snapshots(self) -> list[tuple]:
        with closing(sqlite3.connect(self.data / archive.DATABASE_NAME)) as connection:
            return connection.execute("SELECT run_id, entity_id, payload_json FROM snapshots ORDER BY 1, 2").fetchall()

    def test_a_record_has_only_what_changed_and_rebuilds_whole(self) -> None:
        first = archive.persist(self.data, *models("2027-01-02T01:00:00Z", model("a"), model("b")))
        second = archive.persist(self.data, *models("2027-01-03T01:00:00Z", model("a", speed=11.0), model("c")))
        third = archive.persist(self.data, *models("2027-01-04T01:00:00Z", model("a", speed=11.0), model("b")))
        self.assertEqual(self.written(first)[0], model("a"))
        self.assertEqual(self.written(second), [{"slug": "a", "$delta": {"from": first.run_id, "set": {"/speed": 11.0}, "remove": []}}, model("c")])
        self.assertEqual([row["$delta"] for row in self.written(third)],
                         [{"from": second.run_id, "set": {}, "remove": []}, {"from": first.run_id, "set": {}, "remove": []}])
        before = self.snapshots()
        self.assertEqual(archive.verify(self.data), (3, 6))
        self.assertEqual(archive.rebuild(self.data, replace=True), (3, 6))
        self.assertEqual(self.snapshots(), before)

    def test_a_month_starts_whole(self) -> None:
        archive.persist(self.data, *models("2027-01-31T01:00:00Z", model("a")))
        self.assertEqual(self.written(archive.persist(self.data, *models("2027-02-01T01:00:00Z", model("a")))), [model("a")])

    def test_a_lost_record_is_named(self) -> None:
        first = archive.persist(self.data, *models("2027-01-02T01:00:00Z", model("a")))
        archive.persist(self.data, *models("2027-01-03T01:00:00Z", model("a")))
        first.path.unlink()
        with self.assertRaisesRegex(archive.ArchiveError, first.run_id):
            archive.rebuild(self.data, replace=True)

    def test_a_database_that_is_not_the_records_is_rebuilt_before_use(self) -> None:
        first = archive.persist(self.data, *models("2027-01-02T01:00:00Z", model("a")))
        local = archive.persist(self.data, *models("2027-01-03T01:00:00Z", model("a")))
        local.path.unlink()
        archive.match_database(self.data)
        self.assertEqual([row[0] for row in self.snapshots()], [first.run_id])


if __name__ == "__main__":
    unittest.main()
