import { alpha, mix, token } from "./tokens";
import { fittedAxis, labelPlace, labelStyle, palette, tooltip, GRID, TEXT } from "./charts";
// @ts-ignore
import { duration, integer, logTicks, niceTicks } from "../lib/format.js";
// @ts-ignore
import { modelLabel, groupAnnotations, contiguousRuns, curveStretches, stretchName } from "../lib/labels.js";
import type { Size } from "./echart";
import { FULL, isFull, type View } from "./gestures";
import type { Edge3D } from "./names3d";
// @ts-ignore
import { regions, terraces } from "../lib/frontier.js";

/* ECharts options for the Models chart: two axes in 2D, three in 3D, one engine for both. */

export type Axis = { title: string; log: boolean; unit?: string; percent?: boolean; higherBetter: boolean };
export type Row = {
  key: string; label: string; short: string; group: string;
  /** The model's look (`lookOf`): its shade, its lab's full colour for its name, and its shape. */
  colour: string; hue: string; shape: string;
  hover: string;
  v: number[]; best: boolean; mine: boolean; pinned: boolean; dim: boolean; named: boolean;
  /** The best model inside the reader's limits: ringed and named wherever it is. */
  fit?: boolean;
};

const fmtFor = (a: Axis) => (v: number) => {
  if (!Number.isFinite(v)) return "";
  if (a.unit === "currency") return v < 1 ? `$${+v.toPrecision(2)}` : `$${integer(+v.toPrecision(3))}`;
  if (a.unit === "duration") return duration(v);
  if (a.unit === "integer") return integer(v);
  if (a.unit === "speed") return `${Math.round(v)}/s`;
  if (a.percent) return `${+(v * 100).toFixed(1)}%`;
  return Math.abs(v) >= 100 ? String(Math.round(v)) : String(+v.toFixed(1));
};

// ---------------------------------------------------------------- names

type Name = { name: string; effort: string };
const said = (n: Name) => (n.effort ? `${n.name} ${n.effort}` : n.name);
/** A model's name on a chart, with the effort levels of this stretch in the quiet text colour. */
const nameLabel = (n: Name, colour: string, p = palette()) => ({ formatter: n.effort ? `${n.name} {e|${n.effort}}` : n.name, ...labelStyle(colour),
  rich: { e: { color: p.text, fontFamily: p.sans, fontSize: TEXT.label, fontWeight: 400, textBorderColor: p.card, textBorderWidth: 4 } } });

type Wanted = Name & { colour: string; /** Where it may stand, the best place first. */ at: Array<{ key: string; x: number; y: number }>;
  /** It is on a best line: it keeps off the lines, and with no room beside it, it stands off with a line to its point. */ best: boolean; series?: string };
type Lead = { from: number[]; to: number[]; name: Wanted };

/** A line as points about 6 px apart, which is enough to tell whether something covers it. */
const dotted = (points: number[][]) => points.flatMap(([x, y], i) => {
  const next = points[i + 1];
  if (!next) return [[x, y]];
  const n = Math.max(1, Math.ceil(Math.hypot(next[0] - x, next[1] - y) / 6));
  return Array.from({ length: n }, (_, k) => [x + (next[0] - x) * k / n, y + (next[1] - y) * k / n]);
});
const covers = ([l, t, r, b]: number[], dots: number[][]) => dots.some(([x, y]) => x > l - 2 && x < r + 2 && y > t - 1 && y < b + 1);
const apart = ([l, t, r, b]: number[], boxes: number[][]) => !boxes.some((q) => l < q[2] + 4 && r > q[0] - 4 && t < q[3] && b > q[1]);

/** Gives each name the best place by its points: it never covers another name, a mark or a main line, and keeps off a `faint`
    line where it can. With no room beside its points it stands off, as near as it can. `falls`: the lines fall to the right. */
function placeNames(wanted: Wanted[], lines: number[][][], plot: { width: number; height: number }, o: { falls?: boolean; taken?: number[][]; faint?: number[][][] } = {}) {
  const falls = !!o.falls, taken = [...(o.taken ?? []), ...lines.flat().map(([x, y]) => [x - 7, y - 7, x + 7, y + 7])];
  const spots = new Map<string, { label: any; name: Wanted }>(), leads: Lead[] = [];
  const main = lines.flatMap(dotted), faint = (o.faint ?? []).flatMap(dotted);
  const clear = (box: number[]) => box[0] > 0 && box[2] < plot.width + GRID.right && box[1] > -GRID.top + 20 && box[3] < plot.height && apart(box, taken) && !covers(box, main);
  for (const want of wanted) {
    const w = said(want).length * 7.6;
    const ways = (x: number, y: number) => {
      const upLeft = { box: [x - 8 - w, y - 27, x - 8, y - 9], label: { position: [-2, -12], align: "right", verticalAlign: "middle" } };
      const upRight = { box: [x + 8, y - 27, x + 8 + w, y - 9], label: { position: [14, -12], align: "left", verticalAlign: "middle" } };
      const downRight = { box: [x + 2, y + 9, x + 2 + w, y + 27], label: { position: [8, 24], align: "left", verticalAlign: "middle" } };
      const right = { box: [x + 11, y - 9, x + 11 + w, y + 9], label: { position: "right", distance: 6 } };
      const left = { box: [x - 11 - w, y - 9, x - 11, y + 9], label: { position: "left", distance: 6 } };
      const downLeft = { box: [x - w, y + 9, x, y + 27], label: { position: [5, 23], align: "right", verticalAlign: "middle" } };
      if (falls) return [upRight, right, downLeft, left];
      return want.best ? [upLeft, downRight, right, left] : [right, downLeft, downRight, { ...upLeft, label: { position: [-2, -13], align: "right", verticalAlign: "middle" } }, left];
    };
    // No model on the best line goes without its name, so it can stand off. A short line that crosses nothing is best.
    const sides = [[0.5, 1], [-0.5, 1], [0.5, -1], [-0.5, -1], [1, 0.4], [-1, 0.4], [1, -0.4], [-1, -0.4]];
    type Place = { box: number[]; cost: number; spot?: { key: string; label: any }; lead?: number[][] };
    const places: Place[] = want.at.flatMap((q, i) => ways(q.x, q.y).map((way, k) => ({ box: way.box, cost: i * 2 + k, spot: { key: q.key, label: way.label } })));
    if (want.best) for (const { x, y } of want.at) for (const far of [30, 44, 60, 80, 104, 132]) for (const [dx, dy] of sides) {
      const [cx, cy] = [x + far * dx, y + far * dy], lead = [[x, y], [cx, cy]];
      const crossed = dotted([[x + dx * 12, y + dy * 12], [cx, cy]]).filter(([u, v]) => [...main, ...faint].some(([a, b]) => Math.hypot(a - u, b - v) < 5)).length;
      places.push({ box: dx > 0 ? [cx, cy - 9, cx + w, cy + 9] : [cx - w, cy - 9, cx, cy + 9], cost: 20 + far + crossed * 25, lead });
    }
    // Beside another model's mark a name reads as that model's, so its own mark must be clearly the nearest one.
    const near = (box: number[], marks: { x: number; y: number }[]) => Math.min(...marks.map(({ x, y }) => Math.hypot(Math.max(box[0] - x, 0, x - box[2]), Math.max(box[1] - y, 0, y - box[3]))));
    const others = wanted.filter((other) => other !== want).flatMap((other) => other.at);
    const found = places.filter(({ box }) => clear(box)).map((at) => ({ ...at, cost: at.cost + (covers(at.box, faint) ? 45 : 0) + (near(at.box, others) < Math.min(near(at.box, want.at) + 6, 20) ? 70 : 0) })).sort((a, b) => a.cost - b.cost)[0];
    if (!found) continue;
    taken.push(found.box);
    if (found.spot) { spots.set(found.spot.key, { label: found.spot.label, name: want }); continue; }
    leads.push({ from: found.lead![0], to: found.lead![1], name: want });
    faint.push(...dotted(found.lead!)); // a later name keeps off this line too
  }
  return { spots, leads };
}

/** The line from a point to a name that stands off. */
const leadSeries = (l: Lead, toValue: (at: number[]) => number[]) => ({ type: "line", name: l.name.series, silent: true, symbol: "none", z: 5, animation: false, clip: false,
  lineStyle: { color: l.name.colour, width: 1, opacity: 0.7 }, blur: { lineStyle: { opacity: 0.2 }, label: { opacity: 0.35 } },
  data: [toValue(l.from), { value: toValue(l.to), symbol: "circle", symbolSize: 1, label: { show: true, position: l.to[0] > l.from[0] ? "right" : "left", distance: 2, ...nameLabel(l.name, l.name.colour) } }] });

/** What a chart's marks mean: each model on it, with its shape and its shade, by lab and then the strongest first. */
export type ModelKey = { label: string; colour: string; shape: string };
export function modelKeys(points: Array<{ short: string; hue: string; colour: string; shape: string; score: number }>): ModelKey[] {
  const keys = new Map<string, ModelKey>();
  const sorted = [...points].sort((a, b) => b.score - a.score), labs = [...new Set(sorted.map((q) => q.hue))];
  for (const q of sorted.sort((a, b) => labs.indexOf(a.hue) - labs.indexOf(b.hue) || b.score - a.score)) { const label = modelLabel(q.short); if (!keys.has(label)) keys.set(label, { label, colour: q.colour, shape: q.shape }); }
  return [...keys.values()];
}

// A diamond and a triangle cover less than a circle of the same width, so they are drawn wider.
const markSize = (shape: string, size: number) => size * (shape === "diamond" ? 1.25 : shape === "triangle" ? 1.1 : 1);

// ---------------------------------------------------------------- 2D

export function option2d(o: {
  rows: Row[]; axes: [Axis, Axis]; step: boolean; tiers: boolean; labels: boolean; size: Size; view?: View;
  /** The reader's limits on a plotted measure: drawn as a dashed line at the value, on axis 0 (across) or 1 (up). */
  limits?: Array<{ axis: 0 | 1; value: number; label: string }>;
  /** A fitted trend, as points along the across axis, and its label. */
  trend?: { points: number[][]; label: string } | null;
}) {
  const p = palette();
  const [ax, ay] = o.axes;
  const top = GRID.top, view = o.view ?? FULL, near = !isFull(view);
  const live = o.rows; // the dimmed ones too: a limit that moves must not move the axes
  const xAxis = fittedAxis({ side: "x", name: ax.title, values: live.map((r) => r.v[0]), log: ax.log, length: o.size.width - GRID.left - GRID.right, higherBetter: ax.higherBetter, format: fmtFor(ax), view: view.x });
  const yAxis = fittedAxis({ side: "y", name: ay.title, values: live.map((r) => r.v[1]), log: ay.log, length: o.size.height - top - GRID.bottom, higherBetter: ay.higherBetter, format: fmtFor(ay), view: view.y });
  const series: any[] = [];
  const labelColour = (r: Row) => mix(token(r.hue), p.ink, 0.25);
  const place = (v: number) => (ax.log ? Math.log10(Math.max(v, 1e-12)) : v);
  const [x0, x1] = [xAxis.min ?? 0, xAxis.max ?? 1].map(place);
  const plotWidth = o.size.width - GRID.left - GRID.right;
  // Where each name goes beside the best line: the first place that covers no other name, no large dot and not the line.
  const up = (v: number) => (ay.log ? Math.log10(Math.max(v, 1e-12)) : v);
  const [y0, y1] = [yAxis.min ?? 0, yAxis.max ?? 1].map(up);
  const plotHeight = o.size.height - top - GRID.bottom;
  const px = (r: Row) => [(place(r.v[0]) - x0) / (x1 - x0) * plotWidth, (1 - (up(r.v[1]) - y0) / (y1 - y0)) * plotHeight];
  const inView = (r: Row) => { const [x, y] = px(r); return x >= 0 && x <= plotWidth && y >= 0 && y <= plotHeight; };
  const fitGroup = o.rows.find((f) => f.fit)?.group;
  // The best line has a name for each stretch of one model on it. Every other model has one name, if it is in view: a narrow
  // chart has room for the best line only, and a chart that is zoomed in has room for everyone's.
  const onBest = o.rows.filter((r) => r.best && !r.dim).sort((a, b) => a.v[0] - b.v[0]);
  const ownName = (r: Row) => modelLabel(r.short);
  const stretches = o.step && o.labels ? contiguousRuns(onBest.filter(inView), ownName) as Array<{ group: string; items: Row[] }> : [];
  const onLineNames = new Set(stretches.map((run) => run.group));
  const namedRows: Row[] = o.labels ? groupAnnotations(
    o.rows.filter((r) => (r.named || near) && !r.dim && inView(r) && (r.best || near || o.size.width > 640) && r.group !== fitGroup && !onLineNames.has(ownName(r))),
    ownName,
    (a: Row, b: Row) => Number(!!a.best) - Number(!!b.best) || Number(!!a.mine || !!a.pinned) - Number(!!b.mine || !!b.pinned)
      || (ay.higherBetter ? a.v[1] - b.v[1] : b.v[1] - a.v[1]),
  ) : [];
  const spotOf = (r: Row) => { const [x, y] = px(r); return { key: r.key, x, y }; };
  const byScore = (items: Row[]) => [...items].sort((a, b) => b.v[1] - a.v[1]);
  const { spots, leads } = o.step ? placeNames([
    ...stretches.filter((run) => run.items[0].group !== fitGroup).map((run) => ({ ...stretchName(byScore(run.items).reverse().map((r) => r.short), stretches.filter((other) => other.group === run.group).length > 1),
      colour: labelColour(run.items[0]), best: true, at: byScore(run.items).map(spotOf) })).sort((a, b) => a.at[0].y - b.at[0].y),
    ...byScore(namedRows).map((r) => ({ name: ownName(r), effort: "", colour: labelColour(r), best: false, at: [spotOf(r)] })),
  ], [onBest.map(px)], { width: plotWidth, height: plotHeight }) : { spots: new Map(), leads: [] };
  const labelKeys = new Set(o.step ? [...spots.keys()] : namedRows.map((r: Row) => r.key));
  // A model on the best line is bright and large. The rest are small and quiet: they are what the line is better than.
  const point = (r: Row) => {
    const named = labelKeys.has(r.key), lead = r.best && !r.dim;
    const text = modelLabel(r.short), at = (place(r.v[0]) - x0) / (x1 - x0), spot = spots.get(r.key);
    return {
      name: r.key, value: [r.v[0], r.v[1]], hover: r.hover,
      symbol: r.shape, symbolSize: markSize(r.shape, lead ? 12 : named ? 10 : 8),
      itemStyle: {
        color: r.colour,
        opacity: r.dim ? 0.12 : lead || named || !o.step ? 1 : 0.9,
        // A light edge calls out what is on the best line, whatever its shade.
        borderColor: lead && o.step ? p.ink : p.card, borderWidth: lead ? 1.6 : 1,
      },
      // The hover card names every effort level.
      label: { show: named, ...(spot ? nameLabel(spot.name, labelColour(r), p) : { formatter: text, ...labelStyle(labelColour(r)) }), ...(o.step ? spot?.label : labelPlace(text, at, plotWidth, 6)) },
    };
  };
  // Names that would cover another are hidden; the hover card still names every point.
  const labelled = { labelLayout: { hideOverlap: true } };
  // One series per model. Its reasoning tiers are joined while the reader points at one of them, or always with `tiers`.
  const groups = new Map<string, Row[]>();
  for (const r of o.rows) if (!r.dim) (groups.get(r.group || r.key) ?? groups.set(r.group || r.key, []).get(r.group || r.key)!).push(r);
  for (const g of groups.values()) {
    const colour = token(g[0].hue);
    series.push({ type: "line", z: g.some((r) => r.best) ? 4 : 3, showSymbol: true, showAllSymbol: true, animation: false,
      data: g.sort((a, b) => a.v[0] - b.v[0]).map(point),
      lineStyle: { color: colour, width: 1.5, opacity: o.tiers ? 0.3 : 0 },
      emphasis: { focus: "series", scale: 1.4, lineStyle: { color: colour, width: 2, opacity: 0.9 }, itemStyle: { opacity: 1 } },
      blur: { lineStyle: { opacity: o.tiers ? 0.12 : 0 }, itemStyle: { opacity: 0.35 }, label: { opacity: 0.45 } }, ...labelled });
  }
  const dimmed = o.rows.filter((r) => r.dim);
  if (dimmed.length) series.push({ type: "scatter", z: 1, data: dimmed.map(point) });
  // The best line joins the models that nothing beats on both measures.
  const best = o.rows.filter((r) => r.best && !r.dim).sort((a, b) => a.v[0] - b.v[0]);
  if (o.step && best.length > 1) series.push({ type: "line", silent: true, symbol: "none", z: 2, animation: false,
    data: best.map((r) => [r.v[0], r.v[1]]), lineStyle: { color: alpha(p.ink, 0.7), width: 2.5, cap: "round", join: "round" }, blur: { lineStyle: { opacity: 0.45 } } });
  const toValue = ([x, y]: number[]) => { const [vx, vy] = [x0 + x / plotWidth * (x1 - x0), y0 + (1 - y / plotHeight) * (y1 - y0)]; return [ax.log ? 10 ** vx : vx, ay.log ? 10 ** vy : vy]; };
  for (const l of leads) series.push(leadSeries(l, toValue));
  // A ring marks a model that the reader pinned.
  const ringed = o.rows.filter((r) => r.pinned && !r.dim && !r.fit);
  if (ringed.length) series.push({ type: "scatter", z: 5, silent: true, symbol: "circle", symbolSize: 20,
    data: ringed.map((r) => [r.v[0], r.v[1]]), itemStyle: { color: "rgba(0,0,0,0)", borderColor: p.ink, borderWidth: 1.5 } });
  if (o.trend) series.push({ type: "line", silent: true, symbol: "none", z: 2, animation: false, data: o.trend.points,
    lineStyle: { color: alpha(p.ink, 0.5), width: 1.4, type: [6, 4] }, blur: { lineStyle: { opacity: 0.5 } } });
  if (o.limits?.length) series.push({ type: "line", silent: true, data: [], markLine: {
    silent: true, symbol: "none", animation: false,
    lineStyle: { color: alpha(p.ink, 0.55), type: [4, 4], width: 1.2 },
    label: { color: p.text, fontFamily: p.sans, fontSize: TEXT.tick, position: "insideEndTop" },
    data: o.limits.map((l) => ({ ...(l.axis === 0 ? { xAxis: l.value } : { yAxis: l.value }), label: { formatter: l.label } })),
  } });
  // The best fit inside the reader's limits: a double ring and its name, whatever else is named.
  const fit = o.rows.find((r) => r.fit);
  if (fit) series.push({ type: "scatter", z: 6, silent: true, symbol: "circle", symbolSize: 28,
    data: [{ value: [fit.v[0], fit.v[1]], label: { show: true, formatter: `Best fit · ${modelLabel(fit.short)}`, position: "top",
      ...labelStyle(p.ink, { distance: 10 }) } }],
    itemStyle: { color: "rgba(0,0,0,0)", borderColor: p.ink, borderWidth: 2.4 } });

  return {
    backgroundColor: "transparent", animationDuration: 250,
    textStyle: { fontFamily: p.sans },
    grid: { ...GRID, top },
    xAxis: { ...xAxis, splitLine: { show: false } }, yAxis, tooltip: tooltip(p), series,
    // Changing a measure redraws at once: points sliding from one meaning to another would suggest a link there is not.
    animationDurationUpdate: 0,
  };
}

// ---------------------------------------------------------------- 3D

/*
 * Three measures as terraces: the floor is a limit on each of two measures, and the height is the best score within both.
 * Each terrace has the colour of the model that wins there, so from above the chart is a map of which model to use.
 * The heights only rise as the limits loosen, so from the corner of the tightest limits nothing hides anything else: the
 * camera starts at that corner, and turns no further than the two sides beside it.
 */

const STEPS = 48, BOX = { side: 125, height: 80 };
const DURATIONS = [1, 2, 5, 10, 30, 60, 120, 300, 600, 1800, 3600, 7200, 18000, 43200, 86400];
const lg = (a: Axis) => (v: number) => (a.log ? Math.log10(v) : v);

const tickText = (a: Axis) => (v: number) => a.unit === "duration" ? (v < 60 ? `${v}s` : v < 3600 ? `${v / 60}m` : `${v / 3600}h`) : fmtFor(a)(v);

type Range = { lo: number; hi: number; ticks: number[] };
function range3d(a: Axis, values: number[], room: number): Range {
  const f = lg(a), lo = Math.min(...values), hi = Math.max(...values), pad = (f(hi) - f(lo)) * 0.04 || 0.1;
  const [from, to] = [f(lo) - pad, f(hi) + pad];
  let ticks: number[] = a.log ? a.unit === "duration" ? DURATIONS : logTicks(10 ** from, 10 ** to, room) : niceTicks(from, to, room);
  ticks = ticks.filter((t) => f(t) >= from && f(t) <= to);
  return { lo: from, hi: to, ticks };
}

/** Where the camera may go, from the corner of the tightest limits. */
export function camera3d(axes: Array<{ higherBetter: boolean }>) {
  const [a, b] = axes;
  const corner = a.higherBetter ? (b.higherBetter ? 135 : 45) : (b.higherBetter ? -135 : -45);
  const facing = b.higherBetter ? 180 * Math.sign(corner) : 0; // square on to the first measure
  return { corner, views: { angle: { alpha: 32, beta: corner }, first: { alpha: 0, beta: facing }, second: { alpha: 0, beta: a.higherBetter ? 90 : -90 }, above: { alpha: 90, beta: facing } } };
}

export function option3d(o: {
  size: Size; rows: Row[];
  /** Two measures on the floor and the score. */
  axes: [Axis, Axis, Axis];
  labels: boolean; selected: string | null; surface: boolean;
  /** The reader's limits on the two floor measures: the terraces end there. */
  limits?: [number | null, number | null];
}) {
  const p = palette();
  const [ax, ay, az] = o.axes, [fx, fy, fz] = o.axes.map(lg);
  const [x, y] = [0, 1].map((k) => range3d(o.axes[k], o.rows.map((r) => r.v[k]), 7));
  const tall = range3d(az, o.rows.map((r) => r.v[2]), 6);
  const step = tall.ticks.length > 1 ? tall.ticks[1] - tall.ticks[0] : 1;
  const z = { ...tall, lo: Math.max(0, Math.floor(tall.lo / step) * step), hi: tall.hi };
  const at = (r: Row) => [fx(r.v[0]), fy(r.v[1]), fz(r.v[2])];
  const near = { x: ax.higherBetter ? x.hi : x.lo, y: ay.higherBetter ? y.hi : y.lo };
  const far = { x: ax.higherBetter ? x.lo : x.hi, y: ay.higherBetter ? y.lo : y.hi };
  const live = o.rows.filter((r) => !r.dim);
  const series: any[] = [];

  // The room: a grid on the floor at the ticks, and the score's lines on the two far walls.
  const line = (data: number[][], opacity: number, width = 1) => series.push({ type: "line3D", silent: true, data, lineStyle: { color: alpha(p.ink, opacity), width } });
  for (const t of x.ticks) line([[fx(t), y.lo, z.lo], [fx(t), y.hi, z.lo]], 0.1);
  for (const t of y.ticks) line([[x.lo, fy(t), z.lo], [x.hi, fy(t), z.lo]], 0.1);
  for (const t of z.ticks) line([[near.x, far.y, t], [far.x, far.y, t], [far.x, near.y, t]], 0.1);
  line([[far.x, near.y, z.lo], [near.x, near.y, z.lo], [near.x, far.y, z.lo]], 0.35, 1.5);

  let shown = live, areas: Array<{ group: string; rows: number[]; size: number }> = [];
  const lift = o.surface ? (z.hi - z.lo) * 0.025 : 0; // a mark stands on its terrace, not half inside it
  if (o.surface) {
    const cells = terraces(live.map(at), { steps: STEPS, a: [x.lo, x.hi], b: [y.lo, y.hi], up: [ax.higherBetter, ay.higherBetter] });
    const wide = (x.hi - x.lo) / STEPS, deep = (y.hi - y.lo) / STEPS;
    const caps = (o.limits ?? [null, null]).map((v, k) => (v === null ? null : lg(o.axes[k])(v)));
    const inside = (edge: number, cap: number | null, higher: boolean, size: number) => cap === null || (higher ? edge + size > cap : edge < cap);
    const won = new Set<number>(), data: any[] = [];
    const inReach = (i: number, j: number) => inside(x.lo + i * wide, caps[0], ax.higherBetter, wide) && inside(y.lo + j * deep, caps[1], ay.higherBetter, deep);
    areas = regions(cells.map((column: number[], i: number) => column.map((n, j) => (inReach(i, j) ? n : -1))), (n: number) => modelLabel(live[n].short));
    const chosen = live.some((r) => r.key === o.selected) ? o.selected : null;
    cells.forEach((column: number[], i: number) => column.forEach((n, j) => {
      const left = x.lo + i * wide, front = y.lo + j * deep;
      if (n < 0 || !inReach(i, j)) return;
      won.add(n);
      const r = live[n], colour = mix(r.colour, p.card, chosen && chosen !== r.key ? 0.75 : 0.12);
      data.push({ id: r.key, value: [left + wide / 2, front + deep / 2, fz(r.v[2])], hover: r.hover, itemStyle: { color: colour }, emphasis: { itemStyle: { color: mix(colour, p.ink, 0.25) } } });
    }));
    shown = live.filter((_, n) => won.has(n));
    series.push({ type: "bar3D", data, shading: "lambert", barSize: [BOX.side / STEPS * 1.03, BOX.side / STEPS * 1.03], label: { show: false }, emphasis: { label: { show: false } }, animation: false });
  } else {
    // Without the terraces a point has no ground of its own, so the best ones stand on a stem.
    for (const r of live.filter((row) => row.best)) series.push({ type: "line3D", silent: true, data: [at(r), [fx(r.v[0]), fy(r.v[1]), z.lo]],
      lineStyle: { color: alpha(r.colour, r.key === o.selected ? 1 : 0.45), width: r.key === o.selected ? 3 : 1.5 } });
    shown = o.rows;
  }
  // echarts-gl draws a whole series with one shape and one size.
  const groups = new Map<string, Row[]>();
  for (const r of shown) { const id = `${r.shape}|${o.surface ? 8 : r.best ? 12 : 7}`; (groups.get(id) ?? groups.set(id, []).get(id)!).push(r); }
  for (const [id, rows] of groups) series.push({ type: "scatter3D",
    // echarts-gl keeps the first shape that a series draws, so each shape is a series of its own for good.
    id: `marks ${id}`, symbol: id.split("|")[0], symbolSize: Number(id.split("|")[1]), label: { show: false },
    emphasis: { itemStyle: { color: p.ink }, label: { show: false } },
    data: rows.map((r) => ({ id: r.key, name: "", value: [at(r)[0], at(r)[1], at(r)[2] + lift], hover: r.hover,
      // On a terrace of its own colour a mark is light.
      itemStyle: { color: o.surface ? p.ink : r.colour, opacity: r.dim ? 0.12 : 1 } })) });
  const ringed = shown.filter((r) => (r.pinned || r.fit || (!o.surface && r.mine)) && !r.dim);
  if (ringed.length) series.push({ type: "scatter3D", silent: true, symbol: "circle", symbolSize: 20, data: ringed.map((r) => [at(r)[0], at(r)[1], at(r)[2] + lift]), itemStyle: { color: "rgba(0,0,0,0)", borderColor: p.ink, borderWidth: 2 } });

  // The most important names first: names3d.ts gives each a free place, and leaves out a name with none. On the terraces a
  // model has a name for each area it holds, unless the area is too thin to see.
  const weight = (r: Row) => (r.fit ? 4 : 0) + (r.pinned ? 2 : 0) + (r.mine ? 1 : 0);
  const named: Array<Name & { row: Row; first: boolean }> = [];
  if (o.labels && o.surface) {
    for (const area of areas) {
      const first = !named.some((n) => n.name === area.group), used = new Set(named.map((n) => n.row));
      const rows = area.rows.map((n) => live[n]).filter((r) => !used.has(r)).sort((a, b) => a.v[2] - b.v[2]);
      if (!rows.length || (!first && area.size < 12)) continue;
      named.push({ ...stretchName(rows.map((r) => r.short), areas.filter((other) => other.group === area.group && (other.size >= 12 || other === area)).length > 1), row: rows.at(-1)!, first });
    }
  } else if (o.labels) for (const row of groupAnnotations(shown.filter((r) => (r.named || r.fit) && !r.dim), (r: Row) => modelLabel(r.short),
    (a: Row, b: Row) => weight(a) - weight(b) || a.v[2] - b.v[2]) as Row[]) named.push({ name: modelLabel(row.short), effort: "", row, first: true });
  named.sort((a, b) => weight(b.row) - weight(a.row) || Number(b.first) - Number(a.first) || b.row.v[2] - a.row.v[2]);
  const font = `600 ${TEXT.label}px ${p.sans}`;
  const names = named.slice(0, 16).map((n) => ({ at: at(n.row) as [number, number, number], text: said(n), colour: mix(token(n.row.hue), p.ink, 0.35), halo: p.card, font }));
  // With terraces the floor is a limit, so its titles say so.
  const limit = (a: Axis) => o.surface ? `${a.higherBetter ? "Min" : "Max"} ${/^[A-Z][a-z]/.test(a.title) && a.unit ? a.title[0].toLowerCase() + a.title.slice(1) : a.title}` : a.title;
  const look = { colour: p.text, ink: p.ink, halo: p.card, font: `400 ${TEXT.tick}px ${p.sans}`, titleFont: `600 ${TEXT.title}px ${p.sans}` };
  const edges: Edge3D[] = [
    { ...look, title: limit(ax), from: [x.lo, near.y, z.lo], to: [x.hi, near.y, z.lo], inner: [x.lo, far.y, z.lo], ticks: x.ticks.map((t) => ({ at: [fx(t), near.y, z.lo], text: tickText(ax)(t) })) },
    { ...look, title: limit(ay), from: [near.x, y.lo, z.lo], to: [near.x, y.hi, z.lo], inner: [far.x, y.lo, z.lo], ticks: y.ticks.map((t) => ({ at: [near.x, fy(t), z.lo], text: tickText(ay)(t) })) },
    { ...look, title: az.title, up: true, corners: [[near.x, far.y], [far.x, near.y]], from: [near.x, far.y, z.lo], to: [near.x, far.y, z.hi], inner: [near.x, near.y, z.lo],
      ticks: z.ticks.map((t) => ({ at: [near.x, far.y, t], text: fmtFor(az)(t) })) },
  ];
  const { corner, views } = camera3d([ax, ay]);
  // The box fits the chart at any shape: its diagonal across, and its height with the floor below it.
  const size = Math.round(Math.max(182, 265 * o.size.height / o.size.width));
  const axis = (r: Range) => ({ type: "value", min: r.lo, max: r.hi });
  return {
    names, edges,
    backgroundColor: "transparent", textStyle: { fontFamily: p.sans }, tooltip: tooltip(p),
    xAxis3D: axis(x), yAxis3D: axis(y), zAxis3D: axis(z),
    grid3D: { show: false,
      boxWidth: BOX.side, boxDepth: BOX.side, boxHeight: BOX.height, top: 0, environment: "none", axisPointer: { show: false },
      // The light comes from one side of the corner, so the tops, the left faces and the right faces are three tones.
      light: { main: { intensity: 0.75, alpha: 55, beta: corner + 30 }, ambient: { intensity: 0.5 } },
      viewControl: { projection: "orthographic", orthographicSize: size, minOrthographicSize: 30, maxOrthographicSize: size, ...views.angle, center: [0, -8, 0],
        minAlpha: 0, maxAlpha: 90, minBeta: corner - 45, maxBeta: corner + 45,
        // gestures.ts turns the box.
        damping: 0, rotateSensitivity: 0, zoomSensitivity: 0, panSensitivity: 0, animation: false },
    },
    series,
  };
}
// ---------------------------------------------------------------- plans

/* How much work each plan gets done on one benchmark: x is tasks per week (the plan's weekly API-equivalent value over
   a model's cost per task), y the model's score. Each plan's best trade-offs (more tasks and a higher score than any
   alternative on the same plan) are joined into that plan's curve, named above its first point, where no curve can pass; everything else is a faint dot.
   The line has the plan's colour. The marks on it have the shade and the shape of their model, as on every other chart.
   A plan only covers its provider's models, so each curve holds only those. */
export type PlanSeries = { name: string; colour: string; dash: boolean; /** How many times its usual limit the plan has now, in a promotion. It is drawn as a dotted line beside the usual one. */ promoted?: number; points: Array<{ key: string; label: string; short: string; group: string; family: string; /** The model's look, as on the Models page. */ shape: string; colour: string; hue: string; tasks: number; score: number; hover: string; best: boolean }> };

export function optionPlans(o: { plans: PlanSeries[]; score: Axis; labels: boolean; size: Size; basis?: "week" | "dollar" | "cost"; labelPlan?: string | null; view?: View }) {
  const p = palette();
  const series: any[] = [];
  const taskTicks = (value: number) => {
    const v = Number(value);
    if (!Number.isFinite(v)) return "";
    if (Math.abs(v) >= 1000) return Math.round(v).toLocaleString("en-US");
    if (Math.abs(v) >= 10) return String(Math.round(v));
    return String(+v.toFixed(1));
  };
  const cost = o.basis === "cost";
  const allPoints = o.plans.flatMap((plan) => plan.points);
  const promoted = (plan: PlanSeries, tasks: number) => cost ? tasks / plan.promoted! : tasks * plan.promoted!;
  const plotWidth = o.size.width - GRID.left - GRID.right;
  const xAxis = fittedAxis({ side: "x", name: cost ? "Cost per task" : o.basis === "dollar" ? "Tasks per dollar" : "Tasks per week", values: [...allPoints.map((q) => Number(q.tasks)), ...o.plans.flatMap((plan) => plan.promoted ? plan.points.filter((q) => q.best).map((q) => promoted(plan, q.tasks)) : [])],
      log: true, length: plotWidth, higherBetter: !cost, format: cost ? fmtFor({ title: "", log: true, unit: "currency", higherBetter: false }) : taskTicks, view: o.view?.x });
  const yAxis = fittedAxis({ side: "y", name: o.score.title, values: allPoints.map((q) => q.score), log: false,
      length: o.size.height - GRID.top - GRID.bottom, higherBetter: o.score.higherBetter, format: fmtFor(o.score), view: o.view?.y });
  const along = (v: number) => Math.log(v / (xAxis.min ?? 1)) / Math.log((xAxis.max ?? 10) / (xAxis.min ?? 1));
  // One annotation per model: on the focused plan when it covers the model, otherwise on the curve
  // reaching furthest right, and once per contiguous effort range on that curve.
  const curves = o.plans.map((plan) => ({
    name: plan.name,
    points: plan.points.filter((q) => q.best).sort((a, b) => a.tasks - b.tasks),
  }));
  const plotHeight = o.size.height - GRID.top - GRID.bottom;
  const high = (score: number) => (1 - (score - (yAxis.min ?? 0)) / ((yAxis.max ?? 1) - (yAxis.min ?? 0))) * plotHeight;
  const spotOf = (q: PlanSeries["points"][number]) => ({ key: q.key, x: along(q.tasks) * plotWidth, y: high(q.score) });
  const paths = curves.map((curve) => curve.points.map((q) => { const { x, y } = spotOf(q); return [x, y]; }));
  // A plan's name stands over its first point. Where another name or another plan's line is in its way, it goes higher or
  // to the right.
  const nameSpot = new Map<string, any>();
  const nameAt = (points: any[]) => cost ? points[points.length - 1] : points[0]; // the highest score of the curve
  const taken: number[][] = [];
  if (o.size.width > 640) curves.map((curve, i) => ({ curve, i })).filter(({ curve }) => curve.points.length).sort((a, b) => nameAt(b.curve.points).score - nameAt(a.curve.points).score).forEach(({ curve, i }) => {
    const { x, y } = spotOf(nameAt(curve.points)), half = curve.name.length * 4.7 + 6, others = paths.filter((_, k) => k !== i).flatMap(dotted);
    const over = (lift: number) => ({ box: [x - half, y - 32 - 22 * lift, x + half, y - 10 - 22 * lift], label: { position: "top", distance: 10 + 22 * lift } });
    const places = [over(0), over(1), { box: [x + 10, y - 11, x + 10 + 2 * half, y + 11], label: { position: "right", distance: 12 } }, over(2)]
      .filter(({ box }) => box[1] > -GRID.top && box[2] < plotWidth + GRID.right && apart(box, taken));
    const place = places.find(({ box }) => !covers(box, others)) ?? places[0] ?? over(0);
    nameSpot.set(curve.name, place.label);
    taken.push(place.box);
  });
  const inView = (q: { x: number; y: number }) => q.x >= 0 && q.x <= plotWidth && q.y >= 0 && q.y <= plotHeight;
  const stretches = o.labels ? curveStretches(curves, { groupOf: (q: any) => q.group, xOf: (q: any) => cost ? -q.tasks : q.tasks, preferCurve: o.labelPlan ?? null }) as Array<{ curveIndex: number; items: PlanSeries["points"]; repeated: boolean }> : [];
  const placed = placeNames(stretches.map(({ curveIndex, items, repeated }) => {
    const rising = [...items].sort((a, b) => a.score - b.score);
    return { ...stretchName(rising.map((q) => q.short || q.label), repeated), colour: mix(token(items[0].hue), p.ink, 0.25), best: true, series: curves[curveIndex].name,
      at: rising.reverse().map(spotOf).filter(inView).map((q) => ({ ...q, key: `${curveIndex} ${q.key}` })) };
  }).filter((name) => name.at.length).sort((a, b) => a.at[0].y - b.at[0].y),
  paths.filter((_, i) => !o.plans[i].dash), { width: plotWidth, height: plotHeight }, { falls: !cost, taken, faint: [...paths.filter((_, i) => o.plans[i].dash),
    ...curves.flatMap((curve, i) => o.plans[i].promoted ? [curve.points.map((q) => [along(promoted(o.plans[i], q.tasks)) * plotWidth, high(q.score)])] : [])] });
  o.plans.forEach((plan, planIndex) => {
    const colour = token(plan.colour);
    const best = plan.points.filter((q) => q.best).sort((a, b) => a.tasks - b.tasks);
    // Non-best models stay as a faint backdrop for hover; the plan's trade-off curve is the readable line.
    series.push({
      type: "scatter", name: plan.name, z: 2, symbolSize: 6, silent: false,
      data: plan.points.filter((q) => !q.best).map((q) => ({ name: q.key, value: [q.tasks, q.score], hover: q.hover,
        symbol: q.shape,
        itemStyle: { color: q.colour, opacity: 0.5, borderWidth: 0 } })),
      itemStyle: { borderWidth: 0 },
      emphasis: { focus: "series", itemStyle: { opacity: 0.75 } },
      blur: { itemStyle: { opacity: 0.08 } },
    });
    series.push({
      type: "line", name: plan.name, z: 3, symbol: "circle", symbolSize: 10, smooth: false,
      data: best.map((q) => {
        const spot = placed.spots.get(`${planIndex} ${q.key}`);
        return { name: q.key, value: [q.tasks, q.score], hover: q.hover, symbol: q.shape, symbolSize: markSize(q.shape, plan.dash ? 8 : 11),
          itemStyle: { color: q.colour, borderColor: plan.dash ? p.card : p.ink, borderWidth: plan.dash ? 1 : 1.5 },
          label: spot ? { show: true, ...nameLabel(spot.name, spot.name.colour, p), ...spot.label } : { show: false } };
      }),
      lineStyle: { color: colour, width: 3, type: plan.dash ? "dashed" : "solid" },
      itemStyle: { color: colour, borderColor: p.card, borderWidth: 1.6 },
      labelLayout: { hideOverlap: true },
      emphasis: { focus: "series", lineStyle: { width: 4 } },
      blur: { lineStyle: { opacity: 0.25 }, itemStyle: { opacity: 0.3 }, label: { opacity: 0.35 } },
    });
    if (plan.promoted) series.push({
      type: "line", name: plan.name, z: 1, silent: true, symbol: "none", data: best.map((q) => [promoted(plan, q.tasks), q.score]),
      lineStyle: { color: colour, width: 2, type: [2, 5], cap: "round", opacity: 0.6 }, blur: { lineStyle: { opacity: 0.15 } },
    });
    // The curve falls to the right of its first point, so the space above that point is free for the plan's name.
    // A narrow chart has no room for it: the legend below names the plans there.
    if (best.length && o.size.width > 640) series.push({
      type: "scatter", name: plan.name, z: 5, silent: true, symbolSize: 1, data: [[nameAt(best).tasks, nameAt(best).score]], itemStyle: { color: "transparent", opacity: 1 },
      label: { show: true, formatter: plan.name, ...labelStyle(colour, { fontSize: TEXT.series, fontWeight: 700 }), ...nameSpot.get(plan.name) },
      emphasis: { focus: "series" }, blur: { label: { opacity: 0.25 } },
    });
  });
  const toValue = ([x, y]: number[]) => [(xAxis.min ?? 1) * ((xAxis.max ?? 10) / (xAxis.min ?? 1)) ** (x / plotWidth), (yAxis.max ?? 1) - y / plotHeight * ((yAxis.max ?? 1) - (yAxis.min ?? 0))];
  for (const l of placed.leads) series.push(leadSeries(l, toValue));
  return {
    backgroundColor: "transparent", textStyle: { fontFamily: p.sans }, animationDuration: 250, grid: GRID, tooltip: tooltip(p),
    xAxis,
    yAxis,
    series,
  };
}
