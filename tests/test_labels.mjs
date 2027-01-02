import assert from "node:assert/strict";
import test from "node:test";

import { modelLabel, contiguousRuns, curveAnnotations, groupAnnotations, curveLabels, familyVibrancy, familyShapes, MODEL_SHAPES }
  from "../web/src/lib/labels.js";
import { logTicks } from "../web/src/lib/format.js";
import { sourceOf } from "../web/src/lib/frontier.js";

test("a model label drops its reasoning tier so variants share one name", () => {
  assert.equal(modelLabel("Claude Opus 5.6 (max)"), "Claude Opus 5.6");
  assert.equal(modelLabel("Claude Opus 5.6 (max with fallback)"), "Claude Opus 5.6");
  assert.equal(modelLabel("Claude Fable 5.2"), "Claude Fable 5.2");
});

test("a model's contiguous effort range gets one annotation", () => {
  const points = [
    { key: "opus-high", group: "opus", x: 1 },
    { key: "opus-low", group: "opus", x: 2 },
    { key: "opus-max", group: "opus", x: 3 },
    { key: "sonnet-high", group: "sonnet", x: 4 },
    { key: "opus-other", group: "opus", x: 5 },
  ];
  assert.deepEqual(contiguousRuns(points, (p) => p.group).map((r) => [r.group, r.items.length]), [["opus", 3], ["sonnet", 1], ["opus", 1]]);
  const notes = curveAnnotations(points, (p) => p.group);
  assert.deepEqual(notes.map((n) => n.point.key), ["opus-low", "sonnet-high", "opus-other"]);
});

test("an unordered group keeps its preferred point once", () => {
  const rows = [
    { key: "a-low", group: "a", score: 10, mine: false },
    { key: "a-high", group: "a", score: 20, mine: false },
    { key: "a-mine", group: "a", score: 5, mine: true },
    { key: "b", group: "b", score: 30, mine: false },
  ];
  const chosen = groupAnnotations(rows, (r) => r.group, (a, b) => Number(a.mine) - Number(b.mine) || a.score - b.score);
  assert.deepEqual(chosen.map((r) => r.key).sort(), ["a-mine", "b"]);
});

test("one label per model across plan curves follows the focused curve or the rightmost one", () => {
  const curves = [
    { name: "Pro", points: [{ key: "pro-opus", group: "opus", x: 100 }, { key: "pro-sonnet", group: "sonnet", x: 80 }] },
    { name: "Max", points: [{ key: "max-opus", group: "opus", x: 500 }, { key: "max-sonnet", group: "sonnet", x: 300 }] },
  ];
  let picked = curveLabels(curves, { groupOf: (p) => p.group, xOf: (p) => p.x });
  assert.equal(picked.get("opus").curveIndex, 1);
  assert.equal(picked.get("opus").point.key, "max-opus");
  assert.equal(picked.get("sonnet").point.key, "max-sonnet");
  picked = curveLabels(curves, { groupOf: (p) => p.group, xOf: (p) => p.x, preferCurve: "Pro" });
  assert.equal(picked.get("opus").curveIndex, 0);
  assert.equal(picked.get("opus").point.key, "pro-opus");
});

test("vibrancy runs down a family while families do not affect each other", () => {
  const rows = [
    { group: "opus", family: "Anthropic", score: 64 },
    { group: "sonnet", family: "Anthropic", score: 58 },
    { group: "haiku", family: "Anthropic", score: 50 },
    { group: "mini", family: "OpenAI", score: 40 },
    { group: "gpt", family: "OpenAI", score: 60 },
  ];
  const vib = familyVibrancy(rows, { groupOf: (r) => r.group, familyOf: (r) => r.family, strengthOf: (r) => r.score });
  assert.equal(vib.get("opus"), 1);
  assert.ok(vib.get("sonnet") < vib.get("opus") && vib.get("haiku") < vib.get("sonnet"));
  assert.equal(vib.get("gpt"), 1);
  assert.ok(vib.get("mini") < vib.get("gpt"));
});


test("model shapes follow peak score within a family", () => {
  const rows = [
    { group: "opus", family: "Anthropic", score: 64 },
    { group: "opus-low", family: "Anthropic", score: 20 },
    { group: "sonnet", family: "Anthropic", score: 58 },
    { group: "gpt", family: "OpenAI", score: 60 },
    { group: "mini", family: "OpenAI", score: 40 },
  ];
  const shapes = familyShapes(rows, { groupOf: (r) => r.group, familyOf: (r) => r.family, strengthOf: (r) => r.score });
  assert.equal(shapes.get("opus"), MODEL_SHAPES[0]);
  assert.equal(shapes.get("sonnet"), MODEL_SHAPES[1]);
  assert.equal(shapes.get("opus-low"), MODEL_SHAPES[2]);
  assert.equal(shapes.get("gpt"), MODEL_SHAPES[0]);
  assert.equal(shapes.get("mini"), MODEL_SHAPES[1]);
});

test("log ticks are 1-2-5 when there is room, and whole decades when there is not", () => {
  assert.deepEqual(logTicks(1.5, 60, 10), [2, 5, 10, 20, 50]);
  assert.deepEqual(logTicks(0.004, 40, 4), [0.01, 0.1, 1, 10]);
  assert.ok(logTicks(0.00001, 900000, 4).length <= 5);
  // A span under a decade still gets more than one tick.
  assert.ok(logTicks(3, 7, 10).length >= 3);
});

test("a benchmark names its publisher", () => {
  assert.equal(sourceOf({ group: "AA indexes" }), "Artificial Analysis");
  assert.equal(sourceOf({ group: "DeepSWE" }), "DeepSWE");
});
