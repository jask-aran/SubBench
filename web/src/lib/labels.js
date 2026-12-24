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

// One label per model across several ordered curves. A model is labelled on the named
// focus curve when that curve holds it, otherwise on the curve reaching furthest right;
// within that curve one point represents its contiguous run. Returns group -> { curveIndex, point }.
export function curveLabels(curves, { groupOf, xOf, preferCurve = null }) {
  const chosen = new Map();
  curves.forEach((curve, curveIndex) => {
    for (const note of curveAnnotations(curve.points, groupOf)) {
      const previous = chosen.get(note.group);
      const score = xOf(note.point);
      const focused = preferCurve !== null && curve.name === preferCurve;
      const wasFocused = previous && preferCurve !== null && curves[previous.curveIndex]?.name === preferCurve;
      if (!previous || (focused && !wasFocused) || (!wasFocused && score > previous.score)) {
        chosen.set(note.group, { curveIndex, point: note.point, score });
      }
    }
  });
  return chosen;
}

// Vibrancy per model within its family: the strongest model has the fullest colour,
// the rest fade toward muted while keeping the family's hue. Higher strength is better.
export function familyVibrancy(items, { groupOf, familyOf, strengthOf }) {
  const family = new Map();
  const strength = new Map();
  for (const item of items) {
    const group = groupOf(item);
    const fam = familyOf(item) ?? "";
    if (!family.has(group)) family.set(group, fam);
    const s = Number(strengthOf(item));
    if (Number.isFinite(s)) strength.set(group, Math.max(strength.get(group) ?? -Infinity, s));
  }
  const byFamily = new Map();
  for (const [group, fam] of family) {
    const s = strength.get(group);
    if (s === undefined) continue;
    if (!byFamily.has(fam)) byFamily.set(fam, []);
    byFamily.get(fam).push([group, s]);
  }
  const out = new Map();
  for (const list of byFamily.values()) {
    const ranked = [...new Set(list.map(([, s]) => s))].sort((a, b) => b - a);
    const step = ranked.length <= 1 ? 0 : Math.max(0.16, 0.65 / (ranked.length - 1));
    for (const [group, s] of list) out.set(group, Math.max(0.2, 1 - ranked.indexOf(s) * step));
  }
  return out;
}
