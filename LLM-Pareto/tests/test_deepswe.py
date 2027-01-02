from __future__ import annotations

import unittest

import deepswe

ROW = {"model": "gpt-6-astra", "reasoning_effort": "max", "pass_at_1": 0.7, "pass_at_4": 0.8, "mean_cost_usd": 4.4,
       "mean_duration_seconds": 1132, "mean_output_tokens": 29557, "mean_input_tokens": 1456927, "mean_agent_steps": 28}


class DeepSWETest(unittest.TestCase):
    def test_rows_keep_their_effort_and_the_date_of_the_results(self) -> None:
        document = {"generated_at": "2026-09-22T06:27:15+00:00", "rows": [ROW, {**ROW, "reasoning_effort": "low"}, {**ROW, "model": "a", "reasoning_effort": None}]}
        result = deepswe.extract_leaderboard(document)
        self.assertEqual([(row["model"], row["effort"]) for row in result["results"]], [("a", "default"), ("gpt-6-astra", "low"), ("gpt-6-astra", "max")])
        self.assertEqual(result["generated_at"], "2026-09-22T06:27:15+00:00")

    def test_another_shape_is_an_error(self) -> None:
        for document in ({}, {"generated_at": "x", "rows": [{"model": "a"}]}, {"generated_at": "x", "rows": [{**ROW, "pass_at_1": 70}]}):
            with self.assertRaises(deepswe.ExtractionError):
                deepswe.extract_leaderboard(document)


if __name__ == "__main__":
    unittest.main()
