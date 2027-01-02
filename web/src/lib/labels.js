// Shared rules for chart annotations. Pure: no DOM, so the Node tests import it directly.

// "Claude Opus 5.6 (max)" and "Claude Opus 5.6 (high)" are one model on a chart:
// annotate the model once, not once per reasoning tier.
export function modelLabel(text) {
  const name = String(text ?? "").trim();
  return name.replace(/\s*\([^)]*\)\s*$/, "").trim() || name;
}

// Split an ordered curve into contiguous runs of the same model.
export function contiguousRuns(items, groupOf) {
  const runs = [];
  for (const item of items) {
    const group = groupOf(item);
    const last = runs[runs.length - 1];
    if (last && last.group === group) last.items.push(item);
    else runs.push({ group, items: [item] });
  }
  return runs;
}

// One annotation point per contiguous model run on a curve; the middle of the run
// labels the range without marking every reasoning tier.
export function curveAnnotations(items, groupOf, pick = (run) => run[Math.floor((run.length - 1) / 2)]) {
  return contiguousRuns(items, groupOf).map(({ group, items: run }) => ({ group, point: pick(run), items: run }));
}

// One representative point per model group in an unordered set. prefer(a, b) > 0 keeps a over b.
export function groupAnnotations(items, groupOf, prefer = () => 0) {
  const chosen = new Map();
  for (const item of items) {
    const group = groupOf(item);
    const seen = chosen.get(group);
    if (seen === undefined || prefer(item, seen) > 0) chosen.set(group, item);
  }
  return [...chosen.values()];
}

// The name of a stretch of one model. A model that holds more than one stretch has its effort levels in each name, so the
// stretches can be told apart: { name: "GPT-6.2 Sol", effort: "medium–max" }. `labels` go from the lowest score up.
export function stretchName(labels, repeated) {
  const levels = [...new Set(labels.map((text) => /\(([^)]*)\)\s*$/.exec(text)?.[1]).filter(Boolean))];
  return { name: modelLabel(labels[0]), effort: !repeated || !levels.length ? "" : levels.length === 1 ? levels[0] : `${levels[0]}–${levels.at(-1)}` };
}

// The names of several ordered curves. A model is named on one curve: the focused one when it holds the model, otherwise the
// one that reaches furthest. There it is named again each time the curve comes back to it from another model.
export function curveStretches(curves, { groupOf, xOf, preferCurve = null }) {
  const runs = curves.map((curve) => contiguousRuns(curve.points, groupOf));
  const home = new Map();
  runs.forEach((list, curveIndex) => {
    for (const { group, items } of list) {
      const reach = curves[curveIndex].name === preferCurve ? Infinity : Math.max(...items.map(xOf));
      if (!home.has(group) || reach > home.get(group).reach) home.set(group, { curveIndex, reach });
    }
  });
  return runs.flatMap((list, curveIndex) => list.filter((run) => home.get(run.group).curveIndex === curveIndex)
    .map((run) => ({ curveIndex, ...run, repeated: list.filter((other) => other.group === run.group).length > 1 })));
}
