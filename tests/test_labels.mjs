import assert from "node:assert/strict";
import test from "node:test";

import { modelLabel, contiguousRuns, curveAnnotations, groupAnnotations, curveStretches, stretchName }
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

test("a model is named on one curve, and again each time that curve comes back to it", () => {
  const point = (group, x) => ({ key: `${group}${x}`, group, x });
  const curves = [
    { name: "Pro", points: [point("opus", 80), point("opus", 100), point("sonnet", 120)] },
    { name: "Max", points: [point("opus", 400), point("opus", 500), point("sonnet", 600)] },
    { name: "Plus", points: [point("sol", 5), point("astra", 6), point("sol", 7), point("sol", 8)] },
  ];
  const pick = (preferCurve) => curveStretches(curves, { groupOf: (p) => p.group, xOf: (p) => p.x, preferCurve }).map((run) => [curves[run.curveIndex].name, run.group, run.items.length, run.repeated]);
  const plus = [["Plus", "sol", 1, true], ["Plus", "astra", 1, false], ["Plus", "sol", 2, true]];
  assert.deepEqual(pick(null), [["Max", "opus", 2, false], ["Max", "sonnet", 1, false], ...plus]);
  assert.deepEqual(pick("Pro"), [["Pro", "opus", 2, false], ["Pro", "sonnet", 1, false], ...plus]);
});

test("a stretch says its effort levels only when its model has another stretch", () => {
  const labels = ["GPT-6.2 Sol (medium)", "GPT-6.2 Sol (high)", "GPT-6.2 Sol (max)"];
  assert.deepEqual(stretchName(labels, true), { name: "GPT-6.2 Sol", effort: "medium–max" });
  assert.deepEqual(stretchName(labels.slice(0, 1), true), { name: "GPT-6.2 Sol", effort: "medium" });
  assert.deepEqual(stretchName(labels, false), { name: "GPT-6.2 Sol", effort: "" });
  assert.deepEqual(stretchName(["Qwen4 Max"], true), { name: "Qwen4 Max", effort: "" });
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
