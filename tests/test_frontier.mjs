// The benchmark-frontier arithmetic the site draws: the 2D and 3D Pareto sets, the attainment surface, the budget
// probe, the solver, and the join from usage-log model names to benchmark entities.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { pareto2d, pareto3d, attainmentGrid, bestWithin, solve, normaliseModelName, matchModel, tasksPerEntitlement, indexBundle, points, availableResources, surfaceMetrics, baseKey, sourceDate } from "../web/src/lib/frontier.js";

const pt = (id, score, cost, time) => ({ entity: { id, label: id, family: "OpenAI" }, observation: { score, resources: { cost, time } } });

test("the 2D frontier keeps only points no cheaper point beats", () => {
  const list = [pt("a", 10, 1, 1), pt("b", 30, 2, 1), pt("c", 20, 3, 1), pt("d", 40, 4, 1)];
  assert.deepEqual(pareto2d(list, (p) => p.observation.resources.cost).map((p) => p.entity.id), ["a", "b", "d"]);
});

test("a tie on cost keeps the better score only", () => {
  const list = [pt("a", 10, 1, 1), pt("b", 12, 1, 1)];
  assert.deepEqual(pareto2d(list, (p) => p.observation.resources.cost).map((p) => p.entity.id), ["b"]);
});

test("the 3D set keeps a point that wins on time although it looks dominated on cost", () => {
  const list = [pt("cheap-slow", 50, 1, 100), pt("dear-fast", 50, 5, 10), pt("dominated", 40, 6, 120), pt("best", 80, 9, 90)];
  assert.deepEqual(pareto3d(list).map((p) => p.entity.id).sort(), ["best", "cheap-slow", "dear-fast"]);
});

test("identical points do not dominate each other out of the set", () => {
  assert.equal(pareto3d([pt("x", 1, 1, 1), pt("y", 1, 1, 1)]).length, 2);
});

test("the attainment surface is the best score within both budgets, and never falls as either grows", () => {
  const list = [pt("a", 10, 0.01, 10), pt("b", 50, 1, 100), pt("c", 70, 10, 1000), pt("d", 30, 0.1, 1000)];
  const grid = attainmentGrid(list, { steps: 8 });
  assert.equal(grid.cells[0][0].entity.id, "a");
  assert.equal(grid.cells[8][8].entity.id, "c");
  for (let i = 0; i <= 8; i++) for (let j = 0; j <= 8; j++) {
    const here = grid.cells[i][j]?.observation.score ?? -1;
    if (i < 8) assert.ok((grid.cells[i + 1][j]?.observation.score ?? -1) >= here);
    if (j < 8) assert.ok((grid.cells[i][j + 1]?.observation.score ?? -1) >= here);
  }
});

test("the budget probe returns nothing when nothing fits", () => {
  assert.equal(bestWithin([pt("a", 10, 5, 5)], 1, 1), null);
  assert.equal(bestWithin([pt("a", 10, 5, 5), pt("b", 20, 1, 1)], 6, 6).entity.id, "b");
});

test("the solver picks the cheapest point that clears the target", () => {
  const list = [pt("a", 100, 10, 1), pt("b", 92, 2, 1), pt("c", 80, 1, 1)];
  assert.equal(solve(list, { target: 0.9, getValue: (p) => p.observation.resources.cost }).entity.id, "b");
  assert.equal(solve([], { target: 0.9, getValue: () => 1 }), null);
});

test("usage-log model names normalise to benchmark slugs", () => {
  assert.equal(normaliseModelName("gpt-5.6-sol"), "gpt-5-6-sol");
  assert.equal(normaliseModelName("claude-opus-5-20260724"), "claude-opus-5");
  assert.equal(normaliseModelName("anthropic/Claude_Sonnet 5"), "claude-sonnet-5");
});

test("a usage model matches its benchmark entity, and a newer model matches nothing", () => {
  const models = new Map([
    ["gpt-5-6-sol", { id: "gpt-5-6-sol" }], ["gpt-5.6-sol", { id: "gpt-5.6-sol" }],
    ["claude-opus-5", { id: "claude-opus-5" }], ["claude-fable-5-high", { id: "claude-fable-5-high" }],
  ]);
  assert.equal(matchModel("gpt-5.6-sol", models).id, "gpt-5-6-sol");
  assert.equal(matchModel("claude-opus-5-20260724", models).id, "claude-opus-5");
  assert.equal(matchModel("claude-fable-5", models).id, "claude-fable-5-high");
  // Opus 5.5 is not Opus 5: a model newer than the snapshot must stay unmatched rather than borrow a neighbour.
  assert.equal(matchModel("claude-opus-5-5", models), null);
});

test("tasks per entitlement needs a positive value and a positive price", () => {
  assert.equal(tasksPerEntitlement(100, 2), 50);
  assert.equal(tasksPerEntitlement(null, 2), null);
  assert.equal(tasksPerEntitlement(100, 0), null);
});

test("the shipped bundle loads, and its headline lenses can be charted", () => {
  const bundle = JSON.parse(readFileSync(new URL("../web/public/data/frontier.json", import.meta.url), "utf8"));
  const index = indexBundle(bundle);
  assert.ok(points(index, "aa-intelligence").length > 20);
  assert.ok(availableResources(points(index, "aa-intelligence")).includes("cost"));
  assert.ok(surfaceMetrics(index).some((m) => m.id === "aa-intelligence"));
  // Every Intelligence Index evaluation carries its own score and cost. Artificial
  // Analysis stopped publishing per-evaluation token counts in late 2026, so their
  // cost can be charted but not a cost-and-time surface.
  const evaluations = [...index.metrics.values()].filter((m) => m.id.startsWith("aa-eval-"));
  assert.ok(evaluations.length >= 5);
  for (const metric of evaluations) {
    const list = points(index, metric.id);
    assert.ok(list.length > 0, metric.id);
    assert.ok(availableResources(list).includes("cost"), metric.id);
  }
});

import { paretoN, axisValue, higherIsBetter, axisIsLog, terraces, regions, rankCorrelation, scoreLookup } from "../web/src/lib/frontier.js";

test("the best trade-offs follow each axis's direction, in any number of axes", () => {
  const list = [pt("a", 10, 1, 9), pt("b", 30, 2, 1), pt("c", 20, 3, 5), pt("d", 40, 4, 8)];
  const get = (axis) => (p) => axisValue(axis, p);
  // score up, cost down: a, b, d
  assert.deepEqual(paretoN(list, [get("res:cost"), get("score")], [false, true]).map((p) => p.entity.id).sort(), ["a", "b", "d"]);
  // cost down, time down: a and b (c and d are beaten by b on both)
  assert.deepEqual(paretoN(list, [get("res:cost"), get("res:time")], [false, false]).map((p) => p.entity.id).sort(), ["a", "b"]);
  // three axes agree with pareto3d
  assert.deepEqual(paretoN(list, [get("res:cost"), get("res:time"), get("score")], [false, false, true]).map((p) => p.entity.id).sort(),
    pareto3d(list).map((p) => p.entity.id).sort());
});

test("axis directions and scales", () => {
  assert.equal(higherIsBetter("score"), true);
  assert.equal(higherIsBetter("lens:deepswe-pass1"), true);
  assert.equal(higherIsBetter("res:cost"), false);
  assert.equal(higherIsBetter("res:output_speed"), true);
  assert.equal(axisIsLog("res:cost"), true);
  assert.equal(axisIsLog("score"), false);
});

test("another benchmark's score joins by model and tier", () => {
  const index = indexBundle({
    metrics: [{ id: "a", entity_type: "model" }, { id: "b", entity_type: "model" }],
    entities: { model: [{ id: "m" }], agent: [] },
    observations: [
      { entity_type: "model", entity_id: "m", metric_id: "a", score: 1, variant: "high" },
      { entity_type: "model", entity_id: "m", metric_id: "b", score: 7, variant: "high" },
      { entity_type: "model", entity_id: "m", metric_id: "b", score: 5 },
    ],
  });
  const lookups = new Map([["b", scoreLookup(index, "b")]]);
  const point = { entity: { id: "m" }, observation: { score: 1, variant: "high" } };
  assert.equal(axisValue("lens:b", point, lookups), 7);
  assert.equal(axisValue("lens:b", { entity: { id: "m" }, observation: { score: 1, variant: "low" } }, lookups), 5);
});

test("each terrace is the best score within both limits", () => {
  const points = [[0, 0, 10], [5, 5, 50], [9, 9, 70], [6, 6, 20]];
  for (const up of [[false, false], [true, false], [false, true], [true, true]]) {
    const cells = terraces(points, { steps: 10, a: [0, 10], b: [0, 10], up });
    for (let i = 0; i < 10; i++) for (let j = 0; j < 10; j++) {
      const inside = points.filter((p) => (up[0] ? p[0] >= i : p[0] <= i) && (up[1] ? p[1] >= j : p[1] <= j));
      const best = inside.length ? Math.max(...inside.map((p) => p[2])) : null;
      assert.equal(cells[i][j] < 0 ? null : points[cells[i][j]][2], best, `${up} ${i},${j}`);
    }
  }
});

test("rank correlation reads order, not size, and shares a rank between equal values", () => {
  assert.equal(rankCorrelation([[1, 10], [2, 1000], [3, 1001]]), 1);
  assert.equal(rankCorrelation([[1, 3], [2, 2], [3, 1]]), -1);
  assert.equal(rankCorrelation([[1, 5], [2, 5], [3, 5]]), 0);
});

import { activePromotion, ordinaryValue, promotionOf, usualFiveHour, planPrice, valueMultiple, tasksPerDollar, recentCompletedWeekly, typicalWeeklyValue, planWeeklyValue } from "../web/src/lib/plans.js";

test("plans have a monthly list price and a weekly share of it", () => {
  assert.equal(planPrice("Claude Max 5X").monthly, 100);
  assert.ok(Math.abs(planPrice("ChatGPT Plus").weekly - 20 * 12 / 52) < 1e-9);
  assert.equal(planPrice("Some Future Plan"), null);
});

test("value per dollar compares plans of different sizes on one scale", () => {
  // $1,502 of API value a week on a $100 plan is about 65 times the week's share of its price.
  assert.equal(Math.round(valueMultiple("Claude Max 5X", 1502)), 65);
  assert.equal(valueMultiple("Unknown", 100), null);
  // 100 tasks a week on a $20 plan: 100 / (20 * 12 / 52) tasks per dollar.
  assert.ok(Math.abs(tasksPerDollar("Claude Pro", 200, 2) - 100 / (20 * 12 / 52)) < 1e-9);
});


test("a value without its promotion is divided by the factor, or unknown when only a part of the window had it", () => {
  const week = (reset_key, provider = "claude") => ordinaryValue({ provider, window: "weekly", reset_key, estimate_usd: 600 });
  assert.equal(week("2026-12-14T19:00:00+00:00"), 600);
  assert.equal(week("2026-12-28T19:00:00+00:00"), 300);
  assert.equal(week("2026-12-26T05:42:00+00:00"), null);
  assert.equal(week("2026-12-28T19:00:00+00:00", "codex"), 600);
  const day = (completed_at) => ordinaryValue({ provider: "claude", window: "five_hour", completed_at, estimate_usd: 80 });
  assert.deepEqual([day("2026-12-20"), day("2026-12-21"), day("2026-12-24"), day("2027-01-04")], [80, null, 40, 80]);
});

test("cross-plan comparisons use a typical recent completed week, not a live partial week or a promotion outlier", () => {
  const now = Date.parse("2026-12-24T12:00:00Z");
  const windows = [
    { product: "Claude Pro", window: "weekly", reset_key: "2026-12-14T19:00:00+00:00", estimate_usd: 277.55, tier: "provisional" },
    { product: "Claude Pro", window: "weekly", reset_key: "2026-12-21T19:00:00+00:00", estimate_usd: 313.80, tier: "provisional" },
    { product: "Claude Pro", window: "weekly", reset_key: "2026-12-28T19:00:00+00:00", estimate_usd: 773.62, tier: "provisional" },
    { product: "Claude Pro", window: "weekly", reset_key: "2026-12-21T19:00:00+00:00~via~five_hour", estimate_usd: 999, tier: "confirmed" },
    { product: "Claude Pro", window: "weekly", reset_key: "2026-10-01T19:00:00+00:00", estimate_usd: 999, tier: "confirmed" },
    { product: "Claude Max 5X · Fable", window: "weekly_fable", reset_key: "2026-12-14T19:00:00+00:00", estimate_usd: 600, tier: "confirmed" },
    { product: "Claude Max 5X · Fable", window: "weekly_fable", reset_key: "2026-12-21T19:00:00+00:00", estimate_usd: 800, tier: "confirmed" },
  ];
  const live = { kind: "live", value: 773.62 };
  assert.equal(recentCompletedWeekly(windows, "Claude Pro", now).length, 2);
  assert.equal(typicalWeeklyValue(windows, "Claude Pro", now).value, (277.55 + 313.80) / 2);
  // Odd counts take the middle of the recent completed weeks: one promotion week cannot
  // move the typical figure to its own extreme, whatever quota it covered.
  const three = [
    { product: "Claude Pro", window: "weekly", reset_key: "2026-12-07T19:00:00+00:00", estimate_usd: 300, tier: "confirmed", covered_quota_percent: 40 },
    { product: "Claude Pro", window: "weekly", reset_key: "2026-12-14T19:00:00+00:00", estimate_usd: 310, tier: "confirmed", covered_quota_percent: 35 },
    { product: "Claude Pro", window: "weekly", reset_key: "2026-12-21T19:00:00+00:00", estimate_usd: 900, tier: "confirmed", covered_quota_percent: 100 },
  ];
  assert.equal(typicalWeeklyValue(three, "Claude Pro", now).value, 310);
  assert.equal(typicalWeeklyValue(windows, "Claude Max 5X · Fable", now).value, 700);
  assert.deepEqual(planWeeklyValue("New Plan", live, [], now), { value: 773.62, kind: "live" });
});

test("a promotion does not change a plan's usual value", () => {
  const now = Date.parse("2027-01-02T00:00:00Z");
  const week = (reset_key, estimate_usd, product = "Claude Pro") => ({ provider: "claude", product, window: "weekly", reset_key, estimate_usd });
  const ordinary = [week("2026-12-14T19:00:00+00:00", 298), week("2026-12-21T19:00:00+00:00", 313), week("2026-12-26T05:42:00+00:00", 588)];
  assert.equal(typicalWeeklyValue(ordinary, "Claude Pro", now).value, (298 + 313) / 2);
  // Only a promoted week: it is divided, and says so.
  const only = typicalWeeklyValue([week("2026-12-28T19:00:00+00:00", 2856, "Claude Max 5X")], "Claude Max 5X", now);
  assert.deepEqual([only.value, only.adjusted], [1428, true]);
  // A week that is partly inside is neither usual nor a whole multiple.
  assert.equal(typicalWeeklyValue([ordinary[2]], "Claude Pro", now), null);
  assert.equal(promotionOf({ ...ordinary[2], provider: "codex" }), null);
  const five = (reset_key, estimate_usd) => ({ ...week(reset_key, estimate_usd), window: "five_hour", tier: "confirmed" });
  assert.equal(usualFiveHour([five("2026-12-18T08:50:00Z", 44), five("2026-12-24T11:00:00Z", 79)], "Claude Pro", now), 44);
  assert.equal(usualFiveHour([five("2026-12-24T11:00:00Z", 79)], "Claude Pro", now), 39.5);
  assert.equal(usualFiveHour([five("2026-12-18T08:50:00Z", 44)], "Claude Pro", now), null);
  assert.equal(activePromotion("claude", now).factor, 2);
  assert.equal(activePromotion("claude", Date.parse("2027-01-04T00:00:00Z")), null);
});

test("the levels of one model are one group, whatever their ids are", () => {
  const key = (id, label) => baseKey({ id, label }, {});
  assert.equal(key("deepseek-v4-1-flash", "DeepSeek V4.1 Flash 1214 (max)"), key("deepseek-v4-1-flash-1214-high", "DeepSeek V4.1 Flash 1214 (high)"));
  assert.notEqual(key("deepseek-v4-1-flash", "DeepSeek V4.1 Flash 1214 (max)"), key("deepseek-v4-1-flash-1017-high", "DeepSeek V4.1 Flash 1017 (high)"));
  assert.equal(key("gemini-helium-minimal", "Gemini Helium (minimal)"), key("gemini-helium", "Gemini Helium (xhigh)"));
});

test("a benchmark is dated by its publisher", () => {
  const sources = { aa: { collected_at: "2027-01-02" }, deepswe: { updated_at: "2026-09-22" } };
  assert.equal(sourceDate({ group: "DeepSWE" }, sources), "2026-09-22");
  assert.equal(sourceDate({ group: "AA indexes" }, sources), "2027-01-02");
  assert.equal(sourceDate({ group: "Benchmarks", entity_type: "agent" }, sources), "2027-01-02");
  assert.equal(sourceDate({ group: "CodeBench" }, sources), null);
});

test("an area of the terraces ends where another model comes between", () => {
  const cells = [[0, 1, 2], [0, 3, 2], [-1, 3, 4]], model = ["sol", "astra", "sol", "astra", "sol"];
  assert.deepEqual(regions(cells, (n) => model[n]).map((a) => [a.group, [...a.rows].sort(), a.size]).sort((a, b) => b[2] - a[2] || b[0].localeCompare(a[0])), [["sol", [2, 4], 3], ["astra", [1, 3], 3], ["sol", [0], 2]]);
});
