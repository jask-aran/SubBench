from __future__ import annotations

import unittest

import codebench


def page(rows: list[tuple[str, str, str, str, str]], columns: str = "Model|Score|Cost / task|Tokens / task|Steps / task") -> str:
    head = "<th></th>" + "".join(f"<th><button>{name}</button></th>" for name in columns.split("|"))
    body = "".join(f"<tr><td>{i}</td>" + "".join(f"<td><span>{cell}</span></td>" for cell in row) + "</tr>" for i, row in enumerate(rows, 1))
    return f'<table><tr><td>other</td></tr></table><table aria-label="CodeBench 4.1 results"><tr>{head}</tr>{body}</table>'


ROWS = [("Opus 5.6 Extra High", "60.9%", "$4.62", "69,463", "36"), ("Amazon Ergo", "46.6%", "$1.57", "102,180", "188")]
FILL = [(f"Model {i} Low", "10%", "$1", "1", "1") for i in range(codebench.FEWEST_ROWS)]


class CodeBenchTest(unittest.TestCase):
    def test_reads_every_column_and_splits_the_effort(self) -> None:
        document = codebench.extract_leaderboard(page(ROWS + FILL))
        self.assertEqual(document["version"], "4.1")
        self.assertEqual(document["results"][0], {
            "model": "Opus 5.6", "reasoning_effort": "xhigh", "score_percent": 60.9, "cost_per_task_usd": 4.62,
            "output_tokens_per_task": 69463, "steps_per_task": 36})
        self.assertEqual((document["results"][1]["model"], document["results"][1]["reasoning_effort"]), ("Amazon Ergo", None))

    def test_a_changed_page_is_an_error(self) -> None:
        for broken in ("<html></html>", page(ROWS), page(ROWS + FILL, "Model|Cost|Score|Tokens|Steps"),
                       page([("Opus 5.6 Max", "n/a", "$1", "1", "1")] + FILL), page(ROWS + ROWS + FILL)):
            with self.assertRaises(codebench.ExtractionError):
                codebench.extract_leaderboard(broken)


if __name__ == "__main__":
    unittest.main()
