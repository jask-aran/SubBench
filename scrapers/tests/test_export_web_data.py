from __future__ import annotations

import importlib.util
import unittest
from pathlib import Path


def load_export_module():
    path = Path(__file__).resolve().parent.parent / "export-web-data.py"
    spec = importlib.util.spec_from_file_location("export_web_data", path)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


class SlugResolverTest(unittest.TestCase):
    def setUp(self) -> None:
        self.export = load_export_module()
        entities = {
            "model": {
                "claude-opus-5-6": {
                    "id": "claude-opus-5-6",
                    "label": "Claude Opus 5.6 (Max, Default Fallback)",
                },
                "claude-fable-5-2": {
                    "id": "claude-fable-5-2",
                    "label": "Claude Fable 5.2 (max)",
                },
                "gpt-6-3-astra": {"id": "gpt-6-3-astra", "label": "GPT-6.3 Astra (max)"},
                "kimi-k3-1-pro": {"id": "kimi-k3-1-pro", "label": "Kimi K3.1 Pro"},
                "reflection-beam": {"id": "reflection-beam", "label": "Beam 1.0"},
            }
        }
        self.resolver = self.export.SlugResolver(entities)

    def test_frontiercode_names_join_the_hyphenated_analysis_slug(self) -> None:
        self.assertEqual(self.resolver.resolve("Claude Opus 5.6"), "claude-opus-5-6")
        self.assertEqual(self.resolver.resolve("GPT-6.3 Astra"), "gpt-6-3-astra")
        self.assertEqual(self.resolver.resolve("Claude Fable 5.2"), "claude-fable-5-2")
        self.assertEqual(self.resolver.resolve("Kimi K3.1 Pro"), "kimi-k3-1-pro")

    def test_a_different_display_name_uses_the_entity_label(self) -> None:
        self.assertEqual(self.resolver.resolve("Beam 1.0"), "reflection-beam")

    def test_an_unknown_model_gets_a_consistent_fallback_slug(self) -> None:
        self.assertEqual(self.resolver.resolve("New Model 1.0"), "new-model-1-0")
        self.assertEqual(self.resolver.resolve("new_model.1.0"), "new-model-1-0")

    def test_codebench_names_join_by_their_effort(self) -> None:
        entities = {"model": {
            "gemini-4-neon": {"id": "gemini-4-neon", "label": "Gemini 4 Neon (xhigh)"},
            "gemini-4-neon-high": {"id": "gemini-4-neon-high", "label": "Gemini 4 Neon (high)"},
            "gemini-helium": {"id": "gemini-helium", "label": "Gemini Helium (xhigh)"},
            "claude-opus-5-6": {"id": "claude-opus-5-6", "label": "Claude Opus 5.6 (max)"},
        }}
        join = lambda *row: self.export.codebench_entity(self.export.SlugResolver(entities), *row)[0]
        self.assertEqual(join("Gemini Neon", "xhigh"), "gemini-4-neon")
        self.assertEqual(join("Gemini Neon", "high"), "gemini-4-neon-high")
        self.assertEqual(join("Gemini Helium", "xhigh"), "gemini-helium")
        self.assertEqual(join("Opus 5.6", "max"), "claude-opus-5-6")
        self.assertEqual(join("Opus 5.6", "low"), "claude-opus-5-6-low")

    def test_an_effort_joins_the_entity_of_that_effort(self) -> None:
        entities = {"model": {
            "gemini-4-neon": {"id": "gemini-4-neon", "label": "Gemini 4 Neon (xhigh)"},
            "claude-opus-5-6": {"id": "claude-opus-5-6", "label": "Claude Opus 5.6 (max)"},
            "claude-opus-5-6-xhigh": {"id": "claude-opus-5-6-xhigh", "label": "Claude Opus 5.6 (xhigh)"},
            "deepseek-v4-1-flash": {"id": "deepseek-v4-1-flash", "label": "DeepSeek V4.1 Flash 1214 (max)"},
            "reflection-beam": {"id": "reflection-beam", "label": "Beam 1.0"},
            "muse-wonder": {"id": "muse-wonder", "label": "Muse Wonder (max)"},
        }}
        join = lambda *row: self.export.benchmark_entity(self.export.SlugResolver(entities), *row)[0]
        self.assertEqual(join("Claude Opus 5.6", "xhigh"), "claude-opus-5-6-xhigh")
        self.assertEqual(join("Claude Opus 5.6", "max"), "claude-opus-5-6")
        self.assertEqual(join("Gemini 4 Neon", "max"), "gemini-4-neon-max")  # the plain id is its xhigh
        self.assertEqual(join("DeepSeek V4.1 Flash 1214", "max"), "deepseek-v4-1-flash")
        self.assertEqual(join("Beam 1.0", "max"), "reflection-beam")
        self.assertEqual(join("Beam 1.0", "low"), "reflection-beam-low")
        self.assertEqual(join("SWE-1.7", "na"), "swe-1-7")
        self.assertEqual(join("Muse Wonder 1.0", "max"), "muse-wonder")
        self.assertEqual(join("Claude Opus 5", "max"), "claude-opus-5")
        self.assertEqual(join("Claude Opus 5", "low"), "claude-opus-5-low")


if __name__ == "__main__":
    unittest.main()
