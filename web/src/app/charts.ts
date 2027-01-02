import { alpha, fontOf, token } from "./tokens";
// @ts-ignore
import { PROMOTIONS } from "../lib/plans.js";
// @ts-ignore
import { niceTicks, logTicks, dayMonth, price, duration, integer } from "../lib/format.js";

/*
 * One look for every chart: the text sizes, the axes and the label style. A chart's option is built from these, so an
 * axis reads the same on every page and in a shared image.
 */

export const RESOURCE_FORMAT: Record<string, (v: number) => string> = {
  currency: price, duration, integer, blend: (v: number) => v.toFixed(3), speed: (v: number) => `${Math.round(v)} tok/s`,
};

/** Chart text, in px. A chart is often seen scaled down in a chat or a post, so nothing in it is under 13. */
export const TEXT = { tick: 13, title: 14, label: 14, series: 16 };

export const GRID = { left: 56, right: 28, top: 44, bottom: 60 };

export function palette() {
  return {
    ink: token("--foreground"), text: token("--chart-text"), muted: token("--muted-foreground"), grid: token("--border"), card: token("--card"),
    pop: token("--popover"), sans: fontOf("--font-sans"),
  };
}

export function tooltip(p = palette()) {
  return {
    trigger: "item", confine: true, transitionDuration: 0, borderWidth: 1, padding: [8, 12],
    backgroundColor: p.pop, borderColor: alpha(p.ink, 0.16), textStyle: { color: p.ink, fontFamily: p.sans, fontSize: 13 },
    extraCssText: "border-radius:10px;box-shadow:0 18px 40px -12px rgba(0,0,0,.55);",
    formatter: (params: any) => params.data?.hover ?? "",
  };
}

/** A name on a chart: plain text in its mark's colour, edged in the card's colour so a line behind it does not cut it. */
export function labelStyle(colour: string, opts: { fontSize?: number; fontWeight?: number; distance?: number } = {}) {
  return {
    color: colour, fontFamily: fontOf("--font-sans"), fontSize: opts.fontSize ?? TEXT.label, fontWeight: opts.fontWeight ?? 600,
    textBorderColor: token("--card"), textBorderWidth: 4,
    ...(opts.distance !== undefined ? { distance: opts.distance } : {}),
  };
}

/** Where a point's name goes: above it, to the right, or to the left when the plot ends before the name does. */
export function labelPlace(text: string, at: number, width: number, gap: number, left = false) {
  const fits = !(left && at * width > text.length * 7.8) && at * width + gap + text.length * 7.8 < width + GRID.right;
  return { ...(fits ? { position: [gap, -12], align: "left" } : { position: [-2, -14], align: "right" }), verticalAlign: "middle" };
}

/** The axis title: the measure, its scale, and which way is better. */
function axisName(name: string, side: "x" | "y", log: boolean, higherBetter?: boolean) {
  const way = higherBetter === undefined ? "" : side === "y" ? (higherBetter ? "↑ better" : "↓ better") : (higherBetter ? "better →" : "← better");
  return `{n|${name}${log ? ", log scale" : ""}}${way ? `   {w|${way}}` : ""}`;
}

export function axisLook(side: "x" | "y", p = palette(), left = GRID.left) {
  return {
    nameTextStyle: { fontFamily: p.sans, fontSize: TEXT.title, ...(side === "y" ? { align: "left", padding: [0, 0, 0, -left] } : {}),
      rich: { n: { color: p.ink, fontFamily: p.sans, fontSize: TEXT.title, fontWeight: 600 }, w: { color: p.text, fontFamily: p.sans, fontSize: TEXT.title, fontWeight: 400 } } },
    // The title of the vertical axis lies flat above it: a reader does not have to tilt their head.
    nameLocation: side === "y" ? "end" : "middle", nameGap: side === "y" ? 18 : 34,
    axisLabel: { color: p.text, fontFamily: p.sans, fontSize: TEXT.tick, hideOverlap: true, margin: 10 },
    axisLine: { show: false }, axisTick: { show: false }, splitLine: { lineStyle: { color: p.grid } },
  };
}

/** An axis that fits its values: the plot is filled by what it shows, with a tick about every 40 px up and 64 px across. */
export function fittedAxis(o: { side: "x" | "y"; name: string; values: number[]; log: boolean; length: number; higherBetter?: boolean; format: (v: number) => string; left?: number }): any {
  const look = axisLook(o.side, undefined, o.left);
  const values = o.values.filter((v) => Number.isFinite(v) && (!o.log || v > 0));
  const axis = { ...look, type: o.log ? "log" : "value", name: axisName(o.name, o.side, o.log, o.higherBetter), axisLabel: { ...look.axisLabel, formatter: o.format } };
  if (!values.length) return axis;
  const lo = Math.min(...values), hi = Math.max(...values);
  const room = Math.max(2, Math.round(o.length / (o.side === "y" ? 38 : 64)));
  if (o.log) {
    const room10 = Math.max(0.06, 0.04 * Math.log10(hi / lo));
    const min = lo / 10 ** room10, max = hi * 10 ** room10;
    const ticks = logTicks(min, max, room);
    return { ...axis, min, max, axisTick: { show: false, customValues: ticks }, axisLabel: { ...axis.axisLabel, customValues: ticks } };
  }
  const pad = (hi - lo) * 0.05 || Math.abs(hi) * 0.1 || 1;
  const ticks = niceTicks(lo, hi, room) as number[];
  const step = ticks.length > 1 ? ticks[1] - ticks[0] : pad * 2;
  const tidy = (v: number) => +v.toPrecision(12);
  const min = tidy(Math.floor((lo - pad) / step) * step);
  return { ...axis, min: lo >= 0 ? Math.max(0, min) : min, max: tidy(Math.ceil((hi + pad) / step) * step), interval: tidy(step) };
}

export type ValueLine = { name: string; colour: string; provider?: string; points: Array<{ x: number; y: number; hover: string }> };

/** Value over time: one line per plan, named at its end. */
export function optionValue(o: { lines: ValueLine[]; size: { width: number; height: number } }) {
  const p = palette();
  const all = o.lines.flatMap((line) => line.points);
  const left = 64;
  // A promotion is a band behind the lines, from the Monday of its first week, because a week is drawn at its Monday.
  const first = Math.min(...all.map((q) => q.x)), DAY = 86400000;
  const bands = PROMOTIONS.filter((b: any) => o.lines.some((line) => line.provider === b.provider) && Date.parse(b.to) > first).map((b: any) => {
    const from = Date.parse(b.from), monday = Math.floor(from / DAY) * DAY - ((new Date(from).getUTCDay() + 6) % 7) * DAY;
    return { b, from: monday, to: Math.min(Date.parse(b.to), Date.now()) };
  });
  const last = Math.max(...all.map((q) => q.x), ...bands.map((band: any) => band.to));
  const right = o.size.width > 560 ? 132 : GRID.right;
  return {
    backgroundColor: "transparent", animationDuration: 250, textStyle: { fontFamily: p.sans },
    grid: { ...GRID, left, right, bottom: 36 }, tooltip: tooltip(p),
    xAxis: { ...axisLook("x", p), type: "time", max: last, splitLine: { show: false }, axisLabel: { ...axisLook("x", p).axisLabel, formatter: (v: number) => dayMonth(v) } },
    yAxis: fittedAxis({ side: "y", name: "API value of one full limit", values: [0, ...all.map((q) => q.y)], log: false,
      length: o.size.height - GRID.top - 36, left, format: (v) => `$${integer(v)}` }),
    series: o.lines.map((line, index) => {
      const colour = token(line.colour);
      return { ...(index || !bands.length ? {} : { markArea: { silent: true, itemStyle: { color: alpha(p.ink, 0.07) },
        label: { color: p.text, fontFamily: p.sans, fontSize: TEXT.tick, position: "insideTopRight", align: "right" },
        data: bands.map(({ b, from, to }: any) => [{ xAxis: from, name: `${b.provider === "claude" ? "Claude" : "ChatGPT"} ${b.name.toLowerCase()}, ${b.factor}×` }, { xAxis: to }]) } }), type: "line", name: line.name, symbol: "circle", symbolSize: 9,
        data: line.points.map((q) => ({ value: [q.x, q.y], hover: q.hover })),
        lineStyle: { color: colour, width: 3 }, itemStyle: { color: colour, borderColor: p.card, borderWidth: 1.6 },
        endLabel: { show: right > GRID.right, formatter: line.name, ...labelStyle(colour, { fontSize: TEXT.label, distance: 10 }) },
        labelLayout: { moveOverlap: "shiftY" },
        emphasis: { focus: "series", lineStyle: { width: 4 } },
        blur: { lineStyle: { opacity: 0.18 }, itemStyle: { opacity: 0.2 }, endLabel: { opacity: 0.25 } } };
    }),
  };
}

export function hoverHTML(title: string, rows: Array<[string, string]>, note?: string) {
  const esc = (s: string) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!));
  return `<b>${esc(title)}</b><br>` + rows.map(([k, v]) => `${esc(k)}  <b>${esc(v)}</b>`).join("<br>") + (note ? `<br><span style="font-size:12px">${esc(note)}</span>` : "");
}
