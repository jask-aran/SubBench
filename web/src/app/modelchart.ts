import { alpha, mix, token, SEQUENTIAL } from "./tokens";
import { vibrantColor } from "./annotations";
import { fittedAxis, labelPlace, labelStyle, palette as look, tooltip, GRID, TEXT } from "./charts";
// @ts-ignore
import { duration, integer } from "../lib/format.js";
// @ts-ignore
import { modelLabel, groupAnnotations, curveLabels, familyVibrancy, familyShapes } from "../lib/labels.js";
// @ts-ignore
import { familyColor } from "../lib/frontier.js";
import type { Size } from "./echart";

/* ECharts options for the Models chart: any two axes in 2D, any three in 3D, one engine for both. */

export type Axis = { title: string; log: boolean; unit?: string; percent?: boolean; higherBetter: boolean };
export type Row = {
  key: string; label: string; short: string; colour: string; group: string; hover: string;
  v: number[]; best: boolean; mine: boolean; pinned: boolean; dim: boolean; named: boolean;
  /** Model family and its score on the chosen benchmark, for shared-hue vibrancy. */
  family?: string; score?: number;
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

const palette = () => ({ ...look(), ramp: SEQUENTIAL.map(token) });

// ---------------------------------------------------------------- 2D

export function option2d(o: {
  rows: Row[]; axes: [Axis, Axis]; colourAxis?: Axis | null; step: boolean; tiers: boolean; labels: boolean; size: Size;
  /** The reader's limits on a plotted measure: drawn as a dashed line at the value, on axis 0 (across) or 1 (up). */
  limits?: Array<{ axis: 0 | 1; value: number; label: string }>;
  /** A fitted trend, as points along the across axis, and its label. */
  trend?: { points: number[][]; label: string } | null;
}) {
  const p = palette();
  const [ax, ay] = o.axes;
  const top = o.colourAxis ? GRID.top + 48 : GRID.top;
  const live = o.rows; // the dimmed ones too: a limit that moves must not move the axes
  const xAxis = fittedAxis({ side: "x", name: ax.title, values: live.map((r) => r.v[0]), log: ax.log, length: o.size.width - GRID.left - GRID.right, higherBetter: ax.higherBetter, format: fmtFor(ax) });
  const yAxis = fittedAxis({ side: "y", name: ay.title, values: live.map((r) => r.v[1]), log: ay.log, length: o.size.height - top - GRID.bottom, higherBetter: ay.higherBetter, format: fmtFor(ay) });
  const series: any[] = [];
  const vibrancy = familyVibrancy(o.rows, {
    groupOf: (r: Row) => r.group || r.key,
    familyOf: (r: Row) => r.family ?? r.colour,
    strengthOf: (r: Row) => r.score ?? 0,
  });
  const modelColour = (r: Row) => vibrantColor(r.colour, vibrancy.get(r.group || r.key) ?? 1);
  const labelColour = (r: Row) => mix(token(r.colour), p.ink, 0.25);
  const namedRows: Row[] = o.labels ? groupAnnotations(
    // The best fit has a name of its own, drawn last.
    // A narrow chart has room for the names on the best line only.
    o.rows.filter((r) => r.named && !r.dim && (r.best || o.size.width > 640) && r.group !== o.rows.find((f) => f.fit)?.group),
    (r: Row) => modelLabel(r.short),
    (a: Row, b: Row) => Number(!!a.mine || !!a.pinned) - Number(!!b.mine || !!b.pinned)
      || Number(!!a.best) - Number(!!b.best) || (ay.higherBetter ? a.v[1] - b.v[1] : b.v[1] - a.v[1]),
  ) : [];

  const place = (v: number) => (ax.log ? Math.log10(Math.max(v, 1e-12)) : v);
  const [x0, x1] = [xAxis.min ?? 0, xAxis.max ?? 1].map(place);
  const plotWidth = o.size.width - GRID.left - GRID.right;
  // Where each name goes beside the best line: the first place that covers no other name, no large dot and not the line.
  const up = (v: number) => (ay.log ? Math.log10(Math.max(v, 1e-12)) : v);
  const [y0, y1] = [yAxis.min ?? 0, yAxis.max ?? 1].map(up);
  const plotHeight = o.size.height - top - GRID.bottom;
  const px = (r: Row) => [(place(r.v[0]) - x0) / (x1 - x0) * plotWidth, (1 - (up(r.v[1]) - y0) / (y1 - y0)) * plotHeight];
  const onLine = o.rows.filter((r) => r.best && !r.dim).sort((a, b) => a.v[0] - b.v[0]).map(px);
  const spots = new Map<string, any>();
  if (o.step) {
    // The line as points about 6 px apart, which is enough to tell whether a name covers it.
    const line = onLine.flatMap(([x, y], i) => {
      const next = onLine[i + 1];
      if (!next) return [[x, y]];
      const n = Math.max(1, Math.ceil(Math.hypot(next[0] - x, next[1] - y) / 6));
      return Array.from({ length: n }, (_, k) => [x + (next[0] - x) * k / n, y + (next[1] - y) * k / n]);
    });
    const taken: number[][] = [];
    const clear = ([l, t, rr, b]: number[]) => l > 0 && rr < plotWidth + GRID.right
      && !taken.some((q) => l < q[2] + 4 && rr > q[0] - 4 && t < q[3] && b > q[1]) && !line.some(([x, y]) => x > l - 2 && x < rr + 2 && y > t - 1 && y < b + 1);
    for (const r of [...namedRows].sort((a, b) => Number(b.best) - Number(a.best) || b.v[1] - a.v[1])) {
      const text = modelLabel(r.short), w = text.length * 7.8;
      const own = r.best ? o.rows.filter((q) => q.best && !q.dim && modelLabel(q.short) === text).sort((a, b) => b.v[1] - a.v[1]) : [r];
      const ways = (x: number, y: number) => {
        const upLeft = { box: [x - 8 - w, y - 27, x - 8, y - 9], label: { position: [-2, -12], align: "right", verticalAlign: "middle" } };
        const downRight = { box: [x + 2, y + 9, x + 2 + w, y + 27], label: { position: [8, 24], align: "left", verticalAlign: "middle" } };
        const right = { box: [x + 11, y - 9, x + 11 + w, y + 9], label: { position: "right", distance: 6 } };
        const left = { box: [x - 11 - w, y - 9, x - 11, y + 9], label: { position: "left", distance: 6 } };
        const downLeft = { box: [x - w, y + 9, x, y + 27], label: { position: [5, 23], align: "right", verticalAlign: "middle" } };
        return r.best ? [upLeft, downRight] : [right, downLeft, downRight, { ...upLeft, label: { position: [-2, -13], align: "right", verticalAlign: "middle" } }, left];
      };
      const found = own.flatMap((q) => ways(...(px(q) as [number, number])).map((way) => ({ q, way }))).find(({ way }) => clear(way.box));
      if (found) { taken.push(found.way.box); spots.set(found.q.key, found.way.label); }
    }
  }
  const labelKeys = new Set(o.step ? [...spots.keys()] : namedRows.map((r: Row) => r.key));
  // A model on the best line is bright and large. The rest are small and quiet: they are what the line is better than.
  const point = (r: Row) => {
    const named = labelKeys.has(r.key), lead = r.best && !r.dim;
    const text = modelLabel(r.short), at = (place(r.v[0]) - x0) / (x1 - x0);
    return {
      name: r.key, value: o.colourAxis ? [r.v[0], r.v[1], r.v[2]] : [r.v[0], r.v[1]], hover: r.hover,
      symbol: "circle", symbolSize: lead ? 12 : named ? 10 : 8,
      itemStyle: {
        ...(o.colourAxis ? {} : { color: lead || named ? token(r.colour) : modelColour(r) }),
        opacity: r.dim ? 0.12 : lead || named || o.colourAxis || !o.step ? 1 : 0.7,
        borderColor: p.card, borderWidth: lead ? 2 : 1,
      },
      // One name per model; the hover card names every effort level.
      label: { show: named, formatter: text, ...labelStyle(labelColour(r)), ...(o.step ? spots.get(r.key) : labelPlace(text, at, plotWidth, 6)) },
    };
  };
  // Names that would cover another are hidden; the hover card still names every point.
  const labelled = { labelLayout: { hideOverlap: true } };
  if (o.colourAxis) {
    series.push({ type: "scatter", z: 3, data: o.rows.filter((r) => !r.best).map(point), emphasis: { scale: 1.5 }, ...labelled });
    series.push({ type: "scatter", z: 4, data: o.rows.filter((r) => r.best).map(point), emphasis: { scale: 1.5 }, ...labelled });
  } else {
    // One series per model. Its reasoning tiers are joined while the reader points at one of them, or always with `tiers`.
    const groups = new Map<string, Row[]>();
    for (const r of o.rows) if (!r.dim) (groups.get(r.group || r.key) ?? groups.set(r.group || r.key, []).get(r.group || r.key)!).push(r);
    for (const g of groups.values()) {
      const colour = token(g[0].colour);
      series.push({ type: "line", z: g.some((r) => r.best) ? 4 : 3, showSymbol: true, showAllSymbol: true, animation: false,
        data: g.sort((a, b) => a.v[0] - b.v[0]).map(point),
        lineStyle: { color: colour, width: 1.5, opacity: o.tiers ? 0.3 : 0 },
        emphasis: { focus: "series", scale: 1.4, lineStyle: { color: colour, width: 2, opacity: 0.9 }, itemStyle: { opacity: 1 } },
        blur: { lineStyle: { opacity: 0 }, itemStyle: { opacity: 0.15 }, label: { opacity: 0.2 } }, ...labelled });
    }
    const dimmed = o.rows.filter((r) => r.dim);
    if (dimmed.length) series.push({ type: "scatter", z: 1, data: dimmed.map(point) });
  }
  // The best line joins the models that nothing beats on both measures.
  const best = o.rows.filter((r) => r.best && !r.dim).sort((a, b) => a.v[0] - b.v[0]);
  if (o.step && best.length > 1) series.push({ type: "line", silent: true, symbol: "none", z: 2, animation: false,
    data: best.map((r) => [r.v[0], r.v[1]]), lineStyle: { color: alpha(p.ink, 0.7), width: 2.5, cap: "round", join: "round" }, blur: { lineStyle: { opacity: 0.25 } } });
  // A ring marks a model that the reader pinned.
  const ringed = o.rows.filter((r) => r.pinned && !r.dim && !r.fit);
  if (ringed.length) series.push({ type: "scatter", z: 5, silent: true, symbol: "circle", symbolSize: 20,
    data: ringed.map((r) => [r.v[0], r.v[1]]), itemStyle: { color: "rgba(0,0,0,0)", borderColor: p.ink, borderWidth: 1.5 } });
  if (o.trend) series.push({ type: "line", silent: true, symbol: "none", z: 2, animation: false, data: o.trend.points,
    lineStyle: { color: alpha(p.ink, 0.5), width: 1.4, type: [6, 4] }, blur: { lineStyle: { opacity: 0.5 } },
    endLabel: { show: true, formatter: o.trend.label, color: p.text, fontFamily: p.sans, fontSize: TEXT.tick, distance: 6 } });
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
    // Scroll to zoom, drag to pan; double-click resets.
    dataZoom: [{ type: "inside", xAxisIndex: 0, filterMode: "none" }, { type: "inside", yAxisIndex: 0, filterMode: "none" }],
    ...(o.colourAxis ? { visualMap: {
      type: "continuous", dimension: 2, seriesIndex: series.map((s, i) => (s.type === "scatter" && !s.silent ? i : -1)).filter((i) => i >= 0),
      min: Math.min(...o.rows.map((r) => r.v[2])), max: Math.max(...o.rows.map((r) => r.v[2])),
      inRange: { color: o.colourAxis.higherBetter ? p.ramp : [...p.ramp].reverse() }, calculable: true,
      orient: "horizontal", left: 0, top: 0, itemHeight: 200, itemWidth: 10,
      text: ["", o.colourAxis.title], textGap: 10, textStyle: { color: p.text, fontFamily: p.sans, fontSize: TEXT.tick },
      formatter: fmtFor(o.colourAxis),
    } } : {}),
  };
}

// ---------------------------------------------------------------- 3D

export const VIEWS3D: Record<string, { alpha: number; beta: number }> = {
  iso: { alpha: 22, beta: 38 }, front: { alpha: 0, beta: 0 }, side: { alpha: 0, beta: 90 }, top: { alpha: 89, beta: 0 },
};

// echarts-gl's axes are linear; a log axis is drawn on log10 values with labels in the data's units.
const lg = (a: Axis) => (v: number) => (a.log ? Math.log10(v) : v);

export function option3d(o: {
  size?: Size;
  rows: Row[]; axes: [Axis, Axis, Axis]; labels: boolean; selected: string | null; view: string;
  surface?: { a: number[]; b: number[]; z: Array<Array<number | null>> } | null;
  probe?: { a: number; b: number; z: number | null; a0: number; b0: number } | null;
  lines?: Array<{ colour: string; dash: boolean; points: number[][] }>;
}) {
  const p = palette();
  const [ax, ay, az] = o.axes;
  const [fx, fy, fz] = o.axes.map(lg);
  const zFloor = Math.min(...o.rows.map((r) => fz(r.v[2])));
  const vibrancy = familyVibrancy(o.rows, {
    groupOf: (r: Row) => r.group || r.key,
    familyOf: (r: Row) => r.family ?? r.colour,
    strengthOf: (r: Row) => r.score ?? r.v[1],
  });
  const modelColour = (r: Row) => vibrantColor(r.colour, vibrancy.get(r.group || r.key) ?? 1);
  const labelColour = (r: Row) => mix(token(r.colour), p.ink, 0.25);
  const shapes = familyShapes(o.rows, {
    groupOf: (r: Row) => r.group || r.key,
    familyOf: (r: Row) => r.family ?? r.colour,
    strengthOf: (r: Row) => r.score ?? r.v[1],
  });
  const shapeOf = (r: Row) => shapes.get(r.group || r.key) ?? "circle";
  const axis = (a: Axis) => ({
    type: "value", name: a.title, scale: true,
    nameTextStyle: { color: p.ink, fontFamily: p.sans, fontSize: TEXT.title },
    axisLabel: { textStyle: { color: p.text, fontFamily: p.sans, fontSize: TEXT.tick }, formatter: (v: number) => fmtFor(a)(a.log ? 10 ** v : v) },
    axisLine: { lineStyle: { color: alpha(p.ink, 0.25) } }, axisTick: { show: false },
    splitLine: { lineStyle: { color: alpha(p.ink, 0.08) } }, splitArea: { show: false },
    axisPointer: { lineStyle: { color: alpha(p.ink, 0.6) }, label: { formatter: (v: number) => fmtFor(a)(a.log ? 10 ** Number(v) : Number(v)),
      textStyle: { color: p.ink, backgroundColor: p.pop, fontFamily: p.sans } } },
  });
  const item = (r: Row) => ({
    id: r.key, name: r.named ? modelLabel(r.short) : "", value: [fx(r.v[0]), fy(r.v[1]), fz(r.v[2])], hover: r.hover,
    symbol: shapeOf(r),
    itemStyle: { color: modelColour(r), opacity: r.dim ? 0.12 : r.best ? 1 : 0.75, borderColor: r.best ? p.ink : "transparent", borderWidth: r.best ? 1 : 0 },
  });
  const series: any[] = [];
  if (o.surface) {
    const data: any[] = [];
    o.surface.b.forEach((b, j) => o.surface!.a.forEach((a, i) => data.push([fx(a), fy(b), o.surface!.z[j][i] === null ? "-" : fz(o.surface!.z[j][i] as number)])));
    series.push({ type: "surface", silent: true, data, shading: "color", wireframe: { show: true, lineStyle: { color: alpha(p.ink, 0.12), width: 1 } },
      itemStyle: { opacity: 0.45 }, dataShape: [o.surface.b.length, o.surface.a.length] });
  }
  for (const l of o.lines ?? []) series.push({ type: "line3D", silent: true, data: l.points.map((q) => [fx(q[0]), fy(q[1]), fz(q[2])]),
    lineStyle: { color: token(l.colour), width: 3, opacity: l.dash ? 0.7 : 1 } });
  series.push({ type: "scatter3D", data: o.rows.filter((r) => !r.best).map(item), symbolSize: 7,
    emphasis: { itemStyle: { color: p.ink }, label: { show: false } } });
  const ringed = o.rows.filter((r) => (r.mine || r.pinned || r.fit) && !r.dim);
  if (ringed.length) series.push({ type: "scatter3D", silent: true, symbol: "circle", symbolSize: 20,
    data: ringed.map((r) => [fx(r.v[0]), fy(r.v[1]), fz(r.v[2])]), itemStyle: { color: "rgba(0,0,0,0)", borderColor: p.ink, borderWidth: 2 } });
  // Stems: each best trade-off dropped to the floor, which is what places it in depth.
  for (const r of o.rows.filter((row) => row.best && !row.dim)) {
    series.push({ type: "line3D", silent: true, data: [[fx(r.v[0]), fy(r.v[1]), fz(r.v[2])], [fx(r.v[0]), fy(r.v[1]), zFloor]],
      lineStyle: { color: alpha(modelColour(r), r.key === o.selected ? 1 : 0.45), width: r.key === o.selected ? 3 : 1.5 } });
  }
  if (o.probe) {
    const q = o.probe;
    series.push({ type: "line3D", silent: true, lineStyle: { color: alpha(p.ink, 0.75), width: 2 },
      data: [[fx(q.a0), fy(q.b0), zFloor], [fx(q.a), fy(q.b0), zFloor], [fx(q.a), fy(q.b), zFloor], [fx(q.a0), fy(q.b), zFloor], [fx(q.a0), fy(q.b0), zFloor]] });
    if (q.z !== null) series.push({ type: "line3D", silent: true, lineStyle: { color: p.ink, width: 4 },
      data: [[fx(q.a), fy(q.b), zFloor], [fx(q.a), fy(q.b), fz(q.z)]] });
  }
  series.push({ type: "scatter3D", data: o.rows.filter((r) => r.best).map((r) => ({ ...item(r), name: "" })), symbolSize: 12,
    emphasis: { itemStyle: { color: p.ink } } });
  // Names last, one series each: echarts-gl packs a series' labels into one 256px texture and, when they overflow it,
  // draws none at all. A series per named point gives each label its own texture.
  // At most eight names, best first, skipping any that would sit on top of one already named.
  const span = [0, 1, 2].map((k) => {
    const vs = o.rows.map((r) => [fx, fy, fz][k](r.v[k]));
    return Math.max(1e-9, Math.max(...vs) - Math.min(...vs));
  });
  const pos = (r: Row) => [fx(r.v[0]) / span[0], fy(r.v[1]) / span[1], fz(r.v[2]) / span[2]];
  const placed: number[][] = [];
  const candidates: Row[] = groupAnnotations(
    o.rows.filter((r) => (r.named || r.fit) && !r.dim),
    (r: Row) => r.group || r.key,
    (a: Row, b: Row) => Number(!!a.fit) - Number(!!b.fit) || Number(!!a.mine) - Number(!!b.mine) || a.v[2] - b.v[2],
  ).sort((a: Row, b: Row) => Number(!!b.fit) - Number(!!a.fit) || Number(!!b.mine) - Number(!!a.mine) || b.v[2] - a.v[2]);
  const toName = candidates.filter((r: Row) => {
    if (placed.length >= 8) return false;
    const q = pos(r);
    if (placed.some((c) => Math.hypot(c[0] - q[0], c[1] - q[1], (c[2] - q[2]) * 2.5) < 0.18)) return false;
    placed.push(q);
    return true;
  });
  if (o.labels) for (const r of toName) {
    series.push({ type: "scatter3D", data: [{ ...item(r), name: modelLabel(r.short) }], symbolSize: r.best ? 12 : 7,
      label: { show: true, formatter: "{b}", color: labelColour(r), fontFamily: p.sans, fontSize: TEXT.label, fontWeight: 600, distance: 3 },
      emphasis: { itemStyle: { color: p.ink } } });
  }
  const view = VIEWS3D[o.view] ?? VIEWS3D.iso;
  // Pull the camera back in a short or narrow chart, so the whole box stays in frame at any window size.
  const fit = o.size ? Math.max(1, 700 / Math.min(o.size.height, o.size.width * 0.62)) : 1;
  return {
    backgroundColor: "transparent", textStyle: { fontFamily: p.sans }, tooltip: tooltip(p),
    xAxis3D: axis(ax), yAxis3D: axis(ay), zAxis3D: axis(az),
    grid3D: {
      boxWidth: 125, boxDepth: 125, boxHeight: 85, top: 0,
      environment: "none", light: { main: { intensity: 1.1 }, ambient: { intensity: 0.4 } },
      axisPointer: { show: true, lineStyle: { color: alpha(p.ink, 0.5) } },
      viewControl: { projection: "perspective", alpha: view.alpha, beta: view.beta, distance: Math.round(230 * fit), minDistance: 110, maxDistance: 520,
        // No inertia: the box turns exactly as far as the pointer moves and stops when it stops.
        damping: 0, rotateSensitivity: 1, zoomSensitivity: 1, panSensitivity: 1, animation: true, animationDurationUpdate: 650 },
      axisLine: { lineStyle: { color: alpha(p.ink, 0.25) } },
    },
    ...(o.surface ? { visualMap: { show: false, seriesIndex: 0, dimension: 2, min: Math.min(...o.surface.z.flat().filter((v): v is number => v !== null).map(fz)),
      max: Math.max(...o.surface.z.flat().filter((v): v is number => v !== null).map(fz)), inRange: { color: p.ramp } } } : {}),
    series,
  };
}

// ---------------------------------------------------------------- plans

/* How much work each plan gets done on one benchmark: x is tasks per week (the plan's weekly API-equivalent value over
   a model's cost per task), y the model's score. Each plan's best trade-offs (more tasks and a higher score than any
   alternative on the same plan) are joined into that plan's curve, named above its first point, where no curve can pass; everything else is a faint dot.
   A plan only covers its provider's models, so each curve holds only those. */
export type PlanSeries = { name: string; colour: string; dash: boolean; points: Array<{ key: string; label: string; short: string; group: string; family: string; tasks: number; score: number; hover: string; best: boolean }> };

export function optionPlans(o: { plans: PlanSeries[]; score: Axis; labels: boolean; size: Size; basis?: "week" | "dollar" | "cost"; labelPlan?: string | null; zoom?: boolean }) {
  const p = palette();
  const series: any[] = [];
  const taskTicks = (value: number) => {
    const v = Number(value);
    if (!Number.isFinite(v)) return "";
    if (Math.abs(v) >= 1000) return Math.round(v).toLocaleString("en-US");
    if (Math.abs(v) >= 10) return String(Math.round(v));
    return String(+v.toFixed(1));
  };
  const allPoints = o.plans.flatMap((plan) => plan.points);
  const plotWidth = o.size.width - GRID.left - GRID.right;
  const cost = o.basis === "cost";
  const xAxis = fittedAxis({ side: "x", name: cost ? "Cost per task" : o.basis === "dollar" ? "Tasks per dollar" : "Tasks per week", values: allPoints.map((q) => Number(q.tasks)),
      log: true, length: plotWidth, higherBetter: !cost, format: cost ? fmtFor({ title: "", log: true, unit: "currency", higherBetter: false }) : taskTicks });
  const along = (v: number) => Math.log(v / (xAxis.min ?? 1)) / Math.log((xAxis.max ?? 10) / (xAxis.min ?? 1));
  const shapes = familyShapes(allPoints, {
    groupOf: (q: any) => q.group,
    familyOf: (q: any) => q.family,
    strengthOf: (q: any) => q.score,
  });
  const shapeOf = (q: any) => shapes.get(q.group) ?? "circle";
  // One annotation per model: on the focused plan when it covers the model, otherwise on the curve
  // reaching furthest right, and once per contiguous effort range on that curve.
  const curves = o.plans.map((plan) => ({
    name: plan.name,
    points: plan.points.filter((q) => q.best).sort((a, b) => a.tasks - b.tasks),
  }));
  const labelsByPlan = new Map<number, Set<string>>();
  if (o.labels) {
    const chosen = curveLabels(curves, {
      groupOf: (q: any) => q.group,
      xOf: (q: any) => cost ? -q.tasks : q.tasks,
      preferCurve: o.labelPlan ?? null,
    });
    for (const { curveIndex, point } of chosen.values()) {
      if (!labelsByPlan.has(curveIndex)) labelsByPlan.set(curveIndex, new Set());
      labelsByPlan.get(curveIndex)!.add(point.key);
    }
  }
  // Plans' names stand over their first points. Where two would touch, the one further right goes a line higher.
  const nameLift = new Map<string, number>();
  const nameAt = (points: any[]) => cost ? points[points.length - 1] : points[0]; // the highest score of the curve
  const starts = curves.filter((c) => c.points.length).map((c) => ({ name: c.name, x: along(nameAt(c.points).tasks) * plotWidth, half: c.name.length * 4.7 + 6 })).sort((a, b) => a.x - b.x);
  starts.forEach((start, i) => {
    const before = starts[i - 1];
    nameLift.set(start.name, before && start.x - start.half < before.x + before.half ? nameLift.get(before.name)! + 1 : 0);
  });
  o.plans.forEach((plan, planIndex) => {
    const colour = token(plan.colour);
    const best = plan.points.filter((q) => q.best).sort((a, b) => a.tasks - b.tasks);
    const labelled = labelsByPlan.get(planIndex);
    // Non-best models stay as a faint backdrop for hover; the plan's trade-off curve is the readable line.
    series.push({
      type: "scatter", name: plan.name, z: 2, symbolSize: 6, silent: false,
      data: plan.points.filter((q) => !q.best).map((q) => ({ name: q.key, value: [q.tasks, q.score], hover: q.hover,
        symbol: shapeOf(q),
        itemStyle: { color: alpha(colour, 0.4), borderWidth: 0 } })),
      itemStyle: { color: alpha(colour, 0.2), borderWidth: 0 },
      emphasis: { focus: "series", itemStyle: { opacity: 0.75 } },
      blur: { itemStyle: { opacity: 0.08 } },
    });
    series.push({
      type: "line", name: plan.name, z: 3, symbol: "circle", symbolSize: 10, smooth: false,
      data: best.map((q) => ({ name: q.key, value: [q.tasks, q.score], hover: q.hover,
        symbol: shapeOf(q), symbolSize: 9,
        itemStyle: { color: colour, borderColor: p.card, borderWidth: 1.6 },
        label: labelled?.has(q.key)
          ? { show: true, formatter: modelLabel(q.short || q.label), ...labelPlace(modelLabel(q.short || q.label), along(q.tasks), plotWidth, 12, cost), ...labelStyle(colour) }
          : { show: false } })),
      lineStyle: { color: colour, width: 3, type: plan.dash ? "dashed" : "solid" },
      itemStyle: { color: colour, borderColor: p.card, borderWidth: 1.6 },
      labelLayout: { hideOverlap: true },
      emphasis: { focus: "series", lineStyle: { width: 4 } },
      blur: { lineStyle: { opacity: 0.18 }, itemStyle: { opacity: 0.2 }, label: { opacity: 0.22 } },
    });
    // The curve falls to the right of its first point, so the space above that point is free for the plan's name.
    // A narrow chart has no room for it: the legend below names the plans there.
    if (best.length && o.size.width > 640) series.push({
      type: "scatter", name: plan.name, z: 5, silent: true, symbolSize: 1, data: [[nameAt(best).tasks, nameAt(best).score]], itemStyle: { color: "transparent", opacity: 1 },
      label: { show: true, formatter: plan.name, position: "top", ...labelStyle(colour, { fontSize: TEXT.series, fontWeight: 700, distance: 10 + 20 * (nameLift.get(plan.name) ?? 0) }) },
      emphasis: { focus: "series" }, blur: { label: { opacity: 0.25 } },
    });
  });
  return {
    backgroundColor: "transparent", textStyle: { fontFamily: p.sans }, animationDuration: 250, grid: GRID, tooltip: tooltip(p),
    xAxis,
    yAxis: fittedAxis({ side: "y", name: o.score.title, values: allPoints.map((q) => q.score), log: false,
      length: o.size.height - GRID.top - GRID.bottom, higherBetter: o.score.higherBetter, format: fmtFor(o.score) }),
    ...(o.zoom ? { dataZoom: [{ type: "inside", xAxisIndex: 0, filterMode: "none" }, { type: "inside", yAxisIndex: 0, filterMode: "none" }] } : {}),
    series,
  };
}
