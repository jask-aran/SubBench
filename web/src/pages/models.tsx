import { createEffect, createMemo, createResource, createSignal, For, Show, type JSX } from "solid-js";
import { Site, mount } from "../app/shell";
import { Legend, Skeleton } from "../app/bits";
import { Picker, ToggleMenu, type PickGroup } from "../app/picker";
import { XIcon, GripVerticalIcon, RotateCcwIcon, SquareCheckIcon, SquareIcon } from "lucide-solid";
import { Figure, ShareMenu, Tools, type Shared } from "../app/figure";
import { hoverHTML, RESOURCE_FORMAT } from "../app/charts";
import { EChart, type ChartApi } from "../app/echart";
import { option2d, option3d, VIEWS3D, type Row } from "../app/modelchart";
import { loadFrontier, loadReports, personal } from "../app/data";
import { measuredPlans, covers as coversPlan, pointKey, pointLabel, type Plan } from "../app/plans";
import { Segmented, Input, Swatch } from "../conduit/ui/controls";
// @ts-ignore
import { hasColour, labColour, labOf } from "../lib/identity.js";
import { lookOf } from "../app/annotations";
// @ts-ignore
import { modelLabel } from "../lib/labels.js";
// @ts-ignore
import { price, duration, integer, score as fmtScore, shortDate } from "../lib/format.js";
// @ts-ignore
import { points as metricPoints, availableResources, RESOURCES, tasksPerEntitlement, baseKey, AXIS_RESOURCES, axisKind, higherIsBetter, axisIsLog, axisValue, scoreLookup, paretoN, attainmentGridBy, bestWithinBy, sourceOf } from "../lib/frontier.js";

// The fewest models that make a chart worth drawing. A measure that shares fewer with the plotted ones is greyed.
const FEW = 5;

/*
 * Models: every public benchmark in one chart. Y is always a benchmark's score. X is what a task on that benchmark costs,
 * takes or uses, a plan's tasks a week, or another benchmark. Z is a third measure, as colour or depth. So each view has a
 * score in it, and a cost always comes from the same runs as the score beside it. The best trade-offs are the models
 * nothing beats on every chosen measure at once. The limits (cost, time, score) fade what is out of reach and ring the
 * best model inside them; in 3D they draw the budget box under the best-within-budget surface.
 */

type Mode = "model" | "agent";
const params = new URLSearchParams(location.search);
// The plans are compared on the Subscriptions page. An old link to their view here goes there.
const moved = params.get("view") === "plans";
if (moved) location.replace(`/?view=${params.get("basis") === "dollar" ? "dollar" : "week"}${params.get("lens") ? `&lens=${encodeURIComponent(params.get("lens")!)}` : ""}`);
const toLog = (pos: number, [lo, hi]: [number, number]) => 10 ** (Math.log10(lo) + (Math.log10(hi) - Math.log10(lo)) * pos / 1000);
const NONE = "";

function Models() {
  const [index] = createResource(loadFrontier);
  const [reports] = createResource(loadReports);
  const me = createMemo(() => (index() ? personal(index()!, reports() ?? null) : null));
  const weekly = () => me()?.products[0]?.headline.value ?? null;
  const plans = createMemo<Plan[]>(() => measuredPlans(me()?.products ?? [], reports()?.history?.windows ?? []));
  const covers = (plan: Plan, entity: any) => coversPlan(plans(), plan, entity);
  const plansFor = (entity: any) => plans().filter((plan) => covers(plan, entity));
  const planNamed = (axis: string) => plans().find((plan) => `sub:${plan.name}` === axis) ?? null;
  const [onPlans, setOnPlans] = createSignal(false);
  // A task costs its public API price, or what it costs via the cheapest measured plan that covers the model.
  const [priceBasis, setPriceBasis] = createSignal<"api" | "plan">(params.get("price") === "plan" ? "plan" : "api");
  const viaPlans = () => priceBasis() === "plan" && axes().includes("res:cost");

  const [mode, setMode] = createSignal<Mode>(params.get("mode") === "agent" ? "agent" : "model");
  // The chart's axes from the address. An older link could hold the score on X, or another benchmark on Y.
  const asY = params.get("y") || "score", asX = params.get("x") || "res:cost";
  const [lens, setLens] = createSignal(asY.startsWith("lens:") ? asY.slice(5) : params.get("lens") || "aa-intelligence");
  const yAxis = () => "score";
  // What the reader asked for on X and Z. A benchmark without it shows another measure, and the next one that has it
  // shows it again, so a reader can go through the benchmarks on one X.
  const [wantX, setX] = createSignal(asX !== "score" ? asX : asY !== "score" && !asY.startsWith("lens:") ? asY : "res:cost");
  const [wantZ, setZ] = createSignal(params.get("z") === "score" ? NONE : params.get("z") || NONE);
  const [log, setLog] = createSignal(true);
  const [tiers, setTiers] = createSignal(false);
  const [labels, setLabels] = createSignal(true);
  const [bestOnly, setBestOnly] = createSignal(false);
  // Three axes draw flat by default: x and y as chosen, the third as colour. Orbit is the true 3D view, opt-in.
  const [orbit, setOrbit] = createSignal(params.get("orbit") !== "0");
  const [surface, setSurface] = createSignal(params.get("surface") === "1");
  const [chartApi, setChartApi] = createSignal<ChartApi | null>(null);
  const [dragging, setDragging] = createSignal<string | null>(null);
  const [search, setSearch] = createSignal("");
  const [hidden, setHidden] = createSignal<Set<string>>(new Set());
  const [pinned, setPinned] = createSignal<Set<string>>(new Set());
  const [selected, setSelected] = createSignal<string | null>(null);
  // Your limits: slider positions 0-1000 on each measure's own range. A ceiling at 1000, or a floor at 0, is no limit.
  const [limitAt, setLimitAt] = createSignal<Record<string, number>>({});

  const metrics = createMemo(() => (index() ? [...index()!.metrics.values()].filter((m: any) => m.entity_type === mode()) : []));
  const meta = (id = lens()) => index()?.metrics.get(id) as any;
  createEffect(() => {
    if (index() && !metrics().some((m: any) => m.id === lens())) setLens(mode() === "model" ? "aa-intelligence" : "agent-index");
  });

  // ---- axes
  const base = createMemo(() => (index() ? metricPoints(index()!, lens()) : []));
  const own = createMemo(() => availableResources(base()) as string[]);
  const benchmarks = createMemo<PickGroup[]>(() => {
    const groups = new Map<string, any[]>();
    for (const m of metrics()) (groups.get(m.group) ?? groups.set(m.group, []).get(m.group)!).push(m);
    return [...groups].map(([title, list]) => ({ title, items: list.map((m: any) => ({ value: `lens:${m.id}`, label: m.label })) }));
  });
  // What the benchmark on Y can be set against, without the other benchmarks.
  const against = createMemo<PickGroup[]>(() => [
    { title: `${meta()?.label ?? "Benchmark"} runs`, items: AXIS_RESOURCES.filter((k: string) => own().includes(k)).map((k: string) => ({ value: `res:${k}`, label: RESOURCES[k].label })) },
    ...(plans().length && own().includes("cost") ? [{ title: "Tasks per week", items: plans().map((plan) => ({
      value: `sub:${plan.name}`, label: plan.name })) }] : []),
  ].filter((g) => g.items.length));
  const onY = () => `lens:${lens()}`;
  const has = (a: string) => a !== onY() && [...against(), ...benchmarks()].some((g) => g.items.some((item) => item.value === a))
    // The plans exist once the subscription reports arrive; a link that asks for one waits for them.
    || (a.startsWith("sub:") && reports.loading);
  const xAxis = createMemo(() => !index() || has(wantX()) ? wantX() : has("res:cost") ? "res:cost"
    : [...against(), ...benchmarks()].flatMap((g) => g.items).find((item) => item.value !== onY())?.value ?? "res:cost");
  const zAxis = createMemo(() => wantZ() && wantZ() !== xAxis() && (!index() || has(wantZ())) ? wantZ() : NONE);
  createEffect(() => {
    const q = new URLSearchParams({ ...(mode() === "agent" ? { mode: "agent" } : {}), ...(viaPlans() ? { price: "plan" } : {}), lens: lens(), x: xAxis(), y: yAxis(), ...(zAxis() ? { z: zAxis() } : {}), ...(zAxis() && !orbit() ? { orbit: "0" } : {}), ...(zAxis() && orbit() && surface() ? { surface: "1" } : {}) });
    history.replaceState(null, "", `${location.pathname}?${q}`);
  });

  const axes = () => (zAxis() ? [xAxis(), yAxis(), zAxis()] : [xAxis(), yAxis()]);
  const is3d = () => axes().length === 3;
  // Every benchmark's scores by model, so any measure can be counted against the plotted ones.
  const lookups = createMemo(() => {
    const out = new Map();
    if (index()) for (const m of metrics()) out.set(m.id, scoreLookup(index()!, m.id));
    return out;
  });
  const isPlanAxis = (a: string) => a.startsWith("sub:");
  const title = (a: string) => isPlanAxis(a) ? `Tasks per week on ${a.slice(4)}` : a === "score" ? meta()?.label ?? "Score"
    : axisKind(a) === "resource" ? `${RESOURCES[a.slice(4)]?.label ?? a}${a === "res:cost" && viaPlans() ? " via plans" : ""}`
    : meta(a.slice(5))?.label ?? a;
  // In a sentence a benchmark keeps its capitals; a measure does not.
  const inline = (a: string) => axisKind(a) === "resource" || isPlanAxis(a) ? title(a).replace(/^./, (c: string) => c.toLowerCase()) : title(a);
  const unit = (a: string) => isPlanAxis(a) ? "integer" : axisKind(a) === "resource" ? RESOURCES[a.slice(4)]?.unit : undefined;
  const isPercent = (a: string) => (a === "score" ? meta() : axisKind(a) === "lens" ? meta(a.slice(5)) : null)?.format === "percent";
  const fmtAxis = (a: string, v: number) => isPlanAxis(a) ? integer(v) : axisKind(a) === "resource" ? (RESOURCE_FORMAT[unit(a)] ?? String)(v)
    : fmtScore(v, (a === "score" ? meta() : meta(a.slice(5)))?.format);
  const logAxis = (a: string) => log() && (axisIsLog(a) || isPlanAxis(a));
  // The plan that gives a model for the least money: the one with the most API value for each dollar of its price.
  const planOf = (entity: any) => plansFor(entity).filter((plan) => plan.multiple).sort((a, b) => b.multiple! - a.multiple!)[0] ?? null;
  const adjustedCost = (p: any) => {
    const cost = p.observation.resources?.cost;
    if (!(Number.isFinite(cost) && cost > 0)) return null;
    if (!viaPlans()) return cost;
    const multiple = planOf(p.entity)?.multiple;
    return multiple ? cost / multiple : null;
  };
  // A plan axis: the weekly value of the plan covering the model's provider, over the benchmark's cost per task.
  const valueOn = (a: string, p: any) => {
    if (isPlanAxis(a)) {
      // A plan counts only the models it covers; a model from another provider has no value on its axis.
      const plan = planNamed(a), cost = p.observation.resources?.cost;
      return plan && covers(plan, p.entity) && cost > 0 ? plan.value / cost : null;
    }
    if (a === "res:cost") return adjustedCost(p);
    return axisValue(a, p, lookups());
  };

  // ---- the points, with a value on every chosen axis
  const key = pointKey;
  const label = pointLabel;
  // The Filter menu lists labs, or for agents the tools. A lab without a colour, or a tool with few results, is in "Other".
  const tools = createMemo(() => { const n = new Map<string, number>(); for (const p of base()) n.set(p.entity.family, (n.get(p.entity.family) ?? 0) + 1); return n; });
  const groupName = (entity: any): string => entity.agent ? ((tools().get(entity.family) ?? 0) >= 3 ? entity.family : "Other") : hasColour(labOf(entity)) ? labOf(entity) : "Other";
  const needle = () => search().trim().toLowerCase();
  const items = createMemo(() => base()
    .filter((p: any) => !hidden().has(groupName(p.entity)) && (!onPlans() || plansFor(p.entity).length > 0)
      && (!needle() || `${p.entity.label} ${p.entity.id} ${p.entity.family} ${p.entity.agent ?? ""}`.toLowerCase().includes(needle())))
    .map((p: any) => ({ p, v: axes().map((a) => valueOn(a, p)) as number[] }))
    .filter((row: any) => row.v.every((value: number | null, k: number) => value !== null && (!logAxis(axes()[k]) || value > 0))));
  const best = createMemo(() => new Set(paretoN(items(), axes().map((_, k) => (row: any) => row.v[k]), axes().map(higherIsBetter)).map((row: any) => key(row.p))));
  const hover = (row: any) => {
    const o = row.p.observation;
    const rows: Array<[string, string]> = axes().map((a, k) => [title(a), fmtAxis(a, row.v[k])]);
    if (!axes().includes("res:cost") && Number.isFinite(o.resources?.cost)) rows.push(["Cost / task", price(o.resources.cost)]);
    if (viaPlans()) {
      rows.push(["Cheapest via", planOf(row.p.entity)!.name], ["API price / task", price(o.resources.cost)]);
      for (const plan of plansFor(row.p.entity)) if (plan.multiple && plan !== planOf(row.p.entity)) rows.push([`Via ${plan.name}`, price(o.resources.cost / plan.multiple)]);
    }
    for (const plan of plansFor(row.p.entity)) {
      const per = tasksPerEntitlement(plan.value, o.resources?.cost);
      if (per && !axes().includes(`sub:${plan.name}`)) rows.push([`Tasks / week · ${plan.name}`, integer(per)]);
    }
    return hoverHTML(label(row.p), rows, [labOf(row.p.entity), best().has(key(row.p)) ? "best trade-off" : null,
      me()?.mine.has(row.p.entity.id) ? "in measured usage" : null,
      plans().length && !plansFor(row.p.entity).length ? "no measured plan" : null].filter(Boolean).join(" · "));
  };

  // ---- surface: two "less is better" resources and one score
  const surfaceAxes = createMemo(() => {
    if (!is3d()) return null;
    const lower = axes().map((a, k) => ({ a, k })).filter(({ a }) => !higherIsBetter(a) && axisIsLog(a) && !isPlanAxis(a));
    const upper = axes().map((a, k) => ({ a, k })).filter(({ a }) => higherIsBetter(a));
    return lower.length === 2 && upper.length === 1 ? { a: lower[0], b: lower[1], s: upper[0] } : null;
  });
  const span = (k: number): [number, number] => {
    const vs = items().map((r: any) => r.v[k]);
    return vs.length ? [Math.min(...vs), Math.max(...vs)] : [1, 10];
  };
  // The budget box on the floor: the reader's limits on the two floor measures, when both are set.
  const caps = createMemo(() => {
    const s = surfaceAxes();
    if (!s) return null;
    const a = limitValue(s.a.a), b = limitValue(s.b.a);
    return a !== null && b !== null ? { a, b } : null;
  });
  const probe = createMemo(() => {
    const s = surfaceAxes(), c = caps();
    if (!s || !c) return null;
    return bestWithinBy(items(), (r: any) => r.v[s.a.k], (r: any) => r.v[s.b.k], (r: any) => r.v[s.s.k], c.a, c.b);
  });

  // The surface grid depends on the points and axes only, so moving a budget slider never recomputes it.
  const grid = createMemo(() => {
    const s = surfaceAxes();
    if (!s || !surface() || !orbit()) return null;
    const g = attainmentGridBy(items(), (r: any) => r.v[s.a.k], (r: any) => r.v[s.b.k], (r: any) => r.v[s.s.k], { steps: 28 });
    return g && {
      a: Array.from({ length: g.steps + 1 }, (_, i) => g.aAt(i)), b: Array.from({ length: g.steps + 1 }, (_, j) => g.bAt(j)),
      z: Array.from({ length: g.steps + 1 }, (_, j) => Array.from({ length: g.steps + 1 }, (_, i) => g.cells[i][j]?.v[s.s.k] ?? null)),
    };
  });

  const scoreK = () => Math.max(0, axes().findIndex((a) => higherIsBetter(a)));
  // ---- the one chart: one engine for 2D and 3D, so changing an axis or the view redraws in place.
  const flat = () => !is3d() || !orbit();
  const axisMeta = (a: string) => ({ title: title(a), log: logAxis(a), unit: unit(a), percent: isPercent(a), higherBetter: higherIsBetter(a) });
  const rows = createMemo<Row[]>(() => {
    const sk = scoreK();
    const named = new Set([...items()].filter((r: any) => best().has(key(r.p))).sort((a: any, b: any) => b.v[sk] - a.v[sk]).slice(0, zAxis() ? 14 : 24).map((r: any) => key(r.p)));
    return items().map((row: any) => ({
      key: key(row.p), label: label(row.p), short: row.p.entity.label, ...lookOf(row.p.entity),
      // An agent's tiers are one tool with one model, whose name without the tier is its label.
      group: row.p.entity.agent ? modelLabel(row.p.entity.label) : baseKey(row.p.entity, row.p.observation), hover: hover(row), v: row.v, best: best().has(key(row.p)),
      mine: !!me()?.mine.has(row.p.entity.id), pinned: pinned().has(row.p.entity.id),
      dim: (bestOnly() && !best().has(key(row.p))) || (limited() && !within(row.p)),
      named: named.has(key(row.p)) || !!me()?.mine.has(row.p.entity.id), fit: fit() !== null && key(fit().p) === key(row.p),
    }));
  });
  // Two scores against each other: a least-squares line in plotted units, and Pearson's r, say how far they agree.
  const agreement = createMemo(() => {
    const [x, y, z] = axes();
    const isScore = (a: string) => a === "score" || axisKind(a) === "lens";
    if (z || !isScore(x) || !isScore(y)) return null;
    const pts = rows().filter((r) => !r.dim).map((r) => [r.v[0], r.v[1]]);
    const n = pts.length;
    if (n < 5) return null;
    const mx = pts.reduce((s, q) => s + q[0], 0) / n, my = pts.reduce((s, q) => s + q[1], 0) / n;
    let sxy = 0, sxx = 0, syy = 0;
    for (const [a, b] of pts) { sxy += (a - mx) * (b - my); sxx += (a - mx) ** 2; syy += (b - my) ** 2; }
    if (!sxx || !syy) return null;
    const slope = sxy / sxx, r = sxy / Math.sqrt(sxx * syy);
    const lo = Math.min(...pts.map((q) => q[0])), hi = Math.max(...pts.map((q) => q[0]));
    return { r, n, points: [[lo, my + slope * (lo - mx)], [hi, my + slope * (hi - mx)]], label: `r = ${r.toFixed(2)}` };
  });

  const chartOption = (size: { width: number; height: number }) => {
    const r = rows();
    if (flat()) {
      const [x, y, z] = axes();
      return option2d({
        rows: r, axes: [axisMeta(x), axisMeta(y)], colourAxis: z ? axisMeta(z) : null, size, labels: labels(),
        // The staircase reads "nothing above and to the left" only for a cost-like x and a score y, in 2D.
        step: !z && !higherIsBetter(x) && higherIsBetter(y), tiers: !z && tiers() && mode() === "model" && !agreement(),
        trend: z ? null : agreement(),
        limits: LIMITS().flatMap((l) => {
          const v = limitValue(l.key), k = [x, y].indexOf(l.key);
          return v === null || k < 0 ? [] : [{ axis: k as 0 | 1, value: v, label: `${l.floor ? "≥" : "≤"} ${fmtLimit(l.key, v)}` }];
        }),
      });
    }
    // 3D: Across stays across, Up goes up and the third measure is depth. With a surface, the score goes up and the
    // two ceilings lie on the floor, whichever shelf each is on. echarts-gl orders its axes across, depth, up.
    const s = surfaceAxes();
    const order = s ? [s.a.k, s.b.k, s.s.k] : [0, 2, 1];
    const c = caps(), pr = probe();
    return option3d({
      size,
      rows: r.map((row) => ({ ...row, v: order.map((k) => row.v[k]) })), axes: order.map((k) => axisMeta(axes()[k])) as any,
      labels: labels(), selected: selected(), view: "iso", surface: grid(),
      probe: s && c ? { a: c.a, b: c.b, z: pr ? pr.v[s.s.k] : null, a0: span(s.a.k)[0], b0: span(s.b.k)[0] } : null,
    });
  };

  // ---- questions: named views, so a reader starts from a question rather than from empty axes
  type Question = { id: string; title: string;
    x?: string; y?: string; z?: string; orbit?: boolean; surface?: boolean; needs?: string[] };
  // The benchmark from another source that scores the most of this one's models. One from the same source (the parts
  // of an index) agrees with it by construction.
  const otherLens = createMemo(() => {
    if (!index()) return undefined;
    const ids = new Set(base().map((p: any) => p.entity.id));
    // The source is the group's first word: "AA indexes" and "AA benchmarks" are both Artificial Analysis.
    const source = (m: any) => String(m?.group ?? "").split(" ")[0];
    const pick = (other: boolean) => {
      let bestId: string | undefined, most = 9;
      for (const m of metrics() as any[]) {
        if (m.id === lens() || m.group === meta()?.group || (other && source(m) === source(meta()))) continue;
        let shared = 0;
        for (const id of scoreLookup(index()!, m.id).byEntity.keys()) if (ids.has(id)) shared++;
        if (shared > most) { most = shared; bestId = m.id; }
      }
      return bestId;
    };
    return pick(true) ?? pick(false);
  });
  const tokens = () => own().includes("output_tokens") ? "res:output_tokens" : own().includes("total_tokens") ? "res:total_tokens" : own().includes("steps") ? "res:steps" : null;
  const questions = createMemo<Question[]>(() => ([
    { id: "money", title: "Cost", x: "res:cost", y: "score", needs: ["cost"] },
    { id: "fast", title: "Time", x: "res:time", y: "score", needs: ["time"] },
    ...(tokens() ? [{ id: "tokens", title: tokens() === "res:steps" ? "Steps" : "Tokens",
      x: tokens()!, y: "score" }] : []),
    { id: "surface", title: "Cost and time", x: "res:cost", y: "score", z: "res:time", orbit: true, surface: true, needs: ["cost", "time"] },
    ...(otherLens() ? [{ id: "agree", title: "Benchmarks",
      x: `lens:${otherLens()}`, y: "score" }] : []),
  ] as Question[]).filter((q) => (!q.needs || q.needs.every((r) => own().includes(r)))));
  const asked = createMemo(() => questions().find((q) => q.x === xAxis() && (q.z ?? NONE) === zAxis() && (!q.z || orbit() === !!q.orbit)) ?? null);
  const ask = (q: Question) => {
    if (q.x) setX(q.x);
    setZ(q.z ?? NONE);
    if (q.z) { setOrbit(!!q.orbit); setSurface(!!q.surface); }
    setSelected(null);
  };
  // ---- your limits: what you will pay, wait and accept, on any chart
  const LIMITS = createMemo(() => [
    ...(own().includes("cost") ? [{ key: "res:cost", label: viaPlans() ? "Max cost via plans" : "Max cost per task", floor: false }] : []),
    ...(own().includes("time") ? [{ key: "res:time", label: "Max time per task", floor: false }] : []),
    { key: "score", label: `Min ${meta()?.short_label || meta()?.label || "score"}`, floor: true },
  ]);
  // Declarations, not arrow constants: the 3D budget box above reads them before this point in the body.
  function limitRange(key: string): [number, number] {
    const vs = base().map((p: any) => key === "res:cost" ? adjustedCost(p) : axisValue(key, p))
      .filter((v: any) => Number.isFinite(v) && (key === "score" || v > 0)) as number[];
    return vs.length ? [Math.min(...vs), Math.max(...vs)] : [0, 1];
  }
  function limitLog(key: string) { return key !== "score"; }
  function limitValue(key: string): number | null {
    const pos = limitAt()[key];
    const floor = key === "score";
    if (pos === undefined || (floor ? pos <= 0 : pos >= 1000)) return null;
    const [lo, hi] = limitRange(key);
    return limitLog(key) ? toLog(pos, [lo, hi]) : lo + (hi - lo) * pos / 1000;
  }
  const limited = () => LIMITS().some((l) => limitValue(l.key) !== null);
  const within = (p: any) => LIMITS().every((l) => {
    const cap = limitValue(l.key);
    if (cap === null) return true;
    const v = l.key === "res:cost" ? adjustedCost(p) : axisValue(l.key, p);
    return Number.isFinite(v) && (l.floor ? v >= cap : v <= cap * (1 + 1e-9));
  });
  const fit = createMemo(() => {
    if (!limited()) return null;
    let best: any = null;
    for (const row of items() as any[]) {
      if (!within(row.p)) continue;
      const s = row.p.observation.score, c = row.p.observation.resources?.cost ?? Infinity;
      if (!best || s > best.p.observation.score || (s === best.p.observation.score && c < (best.p.observation.resources?.cost ?? Infinity))) best = row;
    }
    return best;
  });
  const fmtLimit = (key: string, v: number) => key === "score" ? fmtScore(v, meta()?.format) : (RESOURCE_FORMAT[RESOURCES[key.slice(4)]?.unit] ?? String)(v);

  // ---- the measures: every one a reader can place, and how many models it shares with what is plotted
  const placedAs = (a: string) => a === onY() ? "Y" : a === xAxis() ? "X" : a && a === zAxis() ? "Z" : null;
  const isBenchmark = (a: string) => a.startsWith("lens:");
  const shared = (a: string) => {
    const others = [xAxis(), yAxis()].filter((o) => o !== a);
    let n = 0;
    for (const p of base() as any[]) {
      if (hidden().has(groupName(p.entity))) continue;
      if (valueOn(a, p) === null || others.some((o) => valueOn(o, p) === null)) continue;
      n++;
    }
    return n;
  };
  // How many models a benchmark would show with the X that is chosen.
  const withX = (a: string) => {
    if (a === onY()) return items().length;
    const x = xAxis() === a ? onY() : wantX();
    let n = 0;
    for (const p of index() ? metricPoints(index()!, a.slice(5)) : []) if (!hidden().has(groupName(p.entity)) && valueOn(x, p) !== null) n++;
    return n;
  };
  const canPlace = (slot: "x" | "y" | "z", a: string) => slot === "y" ? isBenchmark(a)
    : a === onY() ? slot === "x" && isBenchmark(xAxis()) : !(slot === "z" && a === xAxis() && !zAxis());
  // A measure that is on another axis changes places with the one it displaces.
  const place = (slot: "x" | "y" | "z", a: string) => {
    if (!canPlace(slot, a)) return;
    if (slot === "y" && a !== onY()) {
      if (xAxis() === a) setX(onY()); else if (zAxis() === a) setZ(onY());
      setLens(a.slice(5));
    } else if (slot === "x") {
      if (a === onY()) return place("y", xAxis());
      if (zAxis() === a) setZ(xAxis());
      setX(a);
    } else if (slot === "z") {
      if (xAxis() === a) setX(zAxis());
      // A new third measure starts as colour: a flat chart reads at a glance, and depth is one click away.
      if (!zAxis()) setOrbit(false);
      setZ(a);
    }
    setSelected(null); setDragging(null);
  };
  const dropOn = (slot: "x" | "y" | "z") => ({
    onDragOver: (e: DragEvent) => { if (dragging()) { e.preventDefault(); (e.currentTarget as HTMLElement).dataset.over = ""; } },
    onDragLeave: (e: DragEvent) => { delete (e.currentTarget as HTMLElement).dataset.over; },
    onDrop: (e: DragEvent) => { e.preventDefault(); delete (e.currentTarget as HTMLElement).dataset.over; const a = e.dataTransfer?.getData("text/plain") || dragging(); if (a) place(slot, a); },
  });

  const families = createMemo(() => {
    const counts = new Map<string, number>();
    for (const p of base()) counts.set(groupName(p.entity), (counts.get(groupName(p.entity)) || 0) + 1);
    return [...counts.entries()].sort((a, b) => Number(a[0] === "Other") - Number(b[0] === "Other") || b[1] - a[1])
      .map(([name, count]) => ({ name, count, colour: mode() === "model" ? labColour(name) : undefined }));
  });
  const toggle = (name: string) => { const next = new Set<string>(hidden()); next.has(name) ? next.delete(name) : next.add(name); setHidden(next); };
  const pin = (id: string) => { const next = new Set<string>(pinned()); next.has(id) ? next.delete(id) : next.add(id); setPinned(next); };
  const onClick = (event: any) => {
    const id = event?.data?.id ?? event?.data?.name ?? event?.name;
    if (typeof id !== "string") return;
    if (is3d()) setSelected(id === selected() ? null : id);
    pin(id.split("|")[0]);
  };
  const compare = createMemo(() => items().filter((r: any) => pinned().has(r.p.entity.id)));
  const fmtList = (row: any) => axes().map((a, k) => axisKind(a) === "resource" || isPlanAxis(a) ? fmtAxis(a, row.v[k])
    : fmtScore(row.v[k], (a === "score" ? meta() : meta(a.slice(5)))?.format, true)).join(" · ");

  // A click puts a benchmark on Y and any other measure on X. The letters put it on the axes that it can have.
  const measureRow = (item: any, colour?: string) => {
    const n = createMemo(() => isBenchmark(item.value) ? withX(item.value) : shared(item.value));
    const at = () => placedAs(item.value);
    return <li class="sb-measure" data-placed={at() ? "" : undefined} data-few={!at() && n() < FEW ? "" : undefined}
      draggable={true} title={item.label}
      onDragStart={(e) => { e.dataTransfer?.setData("text/plain", item.value); if (e.dataTransfer) e.dataTransfer.effectAllowed = "copy"; setDragging(item.value); }}
      onDragEnd={() => setDragging(null)}>
      <button type="button" class="sb-measure-name" onClick={() => { if (!at()) place(isBenchmark(item.value) ? "y" : "x", item.value); }}>
        <GripVerticalIcon class="sb-measure-grip" />
        <Show when={colour}><Swatch colour={colour!} /></Show>
        <span>{item.short ?? item.label}</span>
        <small>{at() ? "" : n()}</small>
      </button>
      <span class="sb-measure-put" role="group" aria-label={`Put ${item.label} on`}>
        <For each={["Y", "X", "Z"] as const}>{(axis) =>
          <button type="button" disabled={at() !== axis && !canPlace(axis.toLowerCase() as "x" | "y" | "z", item.value)} aria-pressed={at() === axis} aria-label={`${axis} axis`}
            onClick={() => at() !== axis ? place(axis.toLowerCase() as "x" | "y" | "z", item.value) : axis === "Z" && setZ(NONE)}>{axis}</button>}</For>
      </span>
    </li>;
  };
  // Reset goes back to score against cost on the same benchmark, with no limit, filter, search or pin.
  const firstX = () => own().includes("cost") ? "res:cost" : xAxis();
  const changed = () => xAxis() !== firstX() || zAxis() !== NONE || viaPlans() || limited() || hidden().size > 0 || onPlans()
    || needle() !== "" || pinned().size > 0 || bestOnly() || tiers() || !log() || !labels();
  const reset = () => {
    setX("res:cost"); setZ(NONE); setOrbit(true); setSurface(false); setPriceBasis("api"); setLimitAt({});
    setHidden(new Set<string>()); setOnPlans(false); setSearch(""); setPinned(new Set<string>()); setSelected(null);
    setBestOnly(false); setTiers(false); setLog(true); setLabels(true);
  };
  // The same measures in the pickers, each with how many models it shares with the chart.
  const counted = (groups: PickGroup[], count: (a: string) => number) => groups.map((g) => ({ ...g, items: g.items.map((item) => ({ ...item, meta: String(count(item.value)) })) }));
  const yGroups = createMemo<PickGroup[]>(() => counted(benchmarks(), withX));
  const xGroups = createMemo<PickGroup[]>(() => counted([...against(), ...benchmarks().map((g) => ({ title: `${g.title} score`, items: g.items.filter((item) => item.value !== onY() && shared(item.value) > 0) })).filter((g) => g.items.length)], shared));
  // The Measures pane, open where the window has room for it. A choice to open or shut it is kept.
  const [pane, setPane] = createSignal((() => {
    try { const kept = localStorage.getItem("sb-measures"); if (kept) return kept === "open"; } catch { /* not remembered */ }
    return window.innerWidth >= 1200;
  })());
  const togglePane = () => { const next = !pane(); setPane(next); try { localStorage.setItem("sb-measures", next ? "open" : "shut"); } catch { /* not remembered */ } };
  const planColour = (value: string) => plans().find((plan) => `sub:${plan.name}` === value)?.colour;
  const slot = (props: { name: string; slot: "x" | "y" | "z"; children: JSX.Element }) =>
    <span class="sb-shelf" data-slot={props.slot} data-dragging={dragging() ? "" : undefined} {...dropOn(props.slot)}>
      <b>{props.name}</b>{props.children}
    </span>;

  // The axes, and nothing else: it follows what the reader plots.
  const figureTitle = () => `${title(yAxis())} vs ${inline(xAxis())}${is3d() ? ` and ${inline(zAxis())}` : ""}`;
  // The labs on the chart. Via plans, each with the plan that pays for its models.
  const labs = createMemo(() => {
    if (flat() && zAxis()) return [];
    const count = new Map<string, number>();
    for (const row of items()) { const lab = hasColour(labOf(row.p.entity)) ? labOf(row.p.entity) : "Other"; count.set(lab, (count.get(lab) ?? 0) + 1); }
    const via = (lab: string) => [...new Set(items().filter((row: any) => labOf(row.p.entity) === lab).map((row: any) => planOf(row.p.entity)?.name))].join(", ");
    return [...count].sort((a, b) => Number(a[0] === "Other") - Number(b[0] === "Other") || b[1] - a[1])
      .map(([lab]) => ({ label: viaPlans() ? `${lab} via ${via(lab)}` : lab, colour: labColour(lab) as string }));
  });
  const figureSource = () => `Scores and costs: ${sourceOf(meta())}${index()?.bundle?.generated_at ? `, ${shortDate(index()!.bundle.generated_at)}` : ""}`;
  // A 3D chart is taken from the page, at the angle the reader turned it to.
  const turned = () => !flat();
  const shareable = (): Shared => ({ title: figureTitle(), source: figureSource(), option: chartOption, legend: labs(),
    ...(turned() ? { picture: (size, scale) => chartApi()!.picture(size, scale) } : {}) });

  return <Site page="models" fill>
    <Tools label="View" end={<>
      <button type="button" class="sb-chip" aria-pressed={pane()} onClick={togglePane}><Show when={pane()} fallback={<SquareIcon />}><SquareCheckIcon /></Show>Measures</button>
      <div class="sb-find"><Input size="sm" type="search" placeholder="Find a model" aria-label="Find a model" value={search()} onInput={(e) => setSearch(e.currentTarget.value)} /></div>
      <ToggleMenu label="Filter" count={hidden().size || onPlans() ? `${hidden().size ? `${families().length - hidden().size}/${families().length}` : "all"}${onPlans() ? " · on a plan" : ""}` : undefined}
        rows={[
          ...(plans().length ? [{ label: "Only models on a plan", on: onPlans(), toggle: () => setOnPlans(!onPlans()) }] : []),
          ...families().map((f) => ({ label: f.name, on: !hidden().has(f.name), toggle: () => toggle(f.name), meta: String(f.count), swatch: f.colour })),
        ]}
        actions={<div class="sb-chips">
          <button type="button" class="sb-chip" onClick={() => setHidden(new Set<string>())}>All</button>
          <button type="button" class="sb-chip" onClick={() => setHidden(new Set<string>(families().map((f) => f.name)))}>None</button>
        </div>} />
      <ToggleMenu label="Display" rows={[
        { label: "Model names", on: labels(), toggle: () => setLabels(!labels()) },
        { label: "Log scale", on: log(), toggle: () => setLog(!log()) },
        ...(mode() === "model" && !is3d() ? [{ label: "Join reasoning tiers", on: tiers(), toggle: () => setTiers(!tiers()) }] : []),
        { label: "Best trade-offs only", on: bestOnly(), toggle: () => setBestOnly(!bestOnly()) },
        ...(surfaceAxes() && orbit() ? [{ label: "Surface", on: surface(), toggle: () => setSurface(!surface()) }] : []),
      ]} />
      <ShareMenu shared={shareable} /></>}>
      <div class="sb-tabs"><Segmented label="View" size="sm" value={asked()?.id ?? ""} onChange={(id) => { const q = questions().find((x) => x.id === id); if (q) ask(q); }}
        options={questions().map((q) => ({ value: q.id, label: q.title }))} /></div>
    </Tools>
    {/* The three axes, then the settings that those axes have. */}
    <Tools label="Axes">
      <div class="sb-tools-group">
        <Segmented label="Entities" size="sm" value={mode()} onChange={(v) => { setMode(v); setHidden(new Set<string>()); setPinned(new Set<string>()); }}
          options={[{ value: "model", label: "Models" }, { value: "agent", label: "Agents" }]} />
      </div>
      <div class="sb-tools-group">
        {slot({ name: "Y", slot: "y", children:
          <Picker value={onY()} groups={yGroups()} onChoose={(v) => place("y", v)} placeholder="Find a benchmark" title="Y axis" width="xl" /> })}
        {slot({ name: "X", slot: "x", children:
          <Picker value={xAxis()} groups={xGroups()} onChoose={(v) => place("x", v)} placeholder="Find a measure" title="X axis" /> })}
        {slot({ name: "Z", slot: "z", children: <>
          <Picker value={zAxis()} groups={xGroups()} onChoose={(v) => place("z", v)} placeholder="Find a measure" empty="None" title="Z axis" />
          <Show when={zAxis()}><button type="button" class="sb-icon-button" aria-label="Remove Z" onClick={() => setZ(NONE)}><XIcon /></button></Show></> })}
      </div>
      <Show when={zAxis() || (axes().includes("res:cost") && plans().length)}>
        <div class="sb-tools-group">
          <Show when={axes().includes("res:cost") && plans().length}>
            <Segmented label="Cost" size="sm" value={priceBasis()} onChange={(v) => { setPriceBasis(v); setLimitAt({}); }}
              options={[{ value: "api", label: "API price" }, { value: "plan", label: "Via plans" }]} />
          </Show>
          <Show when={zAxis()}>
            <Segmented label="Z as" size="sm" value={orbit() ? "orbit" : "flat"} onChange={(v) => setOrbit(v === "orbit")}
              options={[{ value: "flat", label: "Colour" }, { value: "orbit", label: "3D" }]} />
          </Show>
        </div>
      </Show>
      <Show when={changed()}><button type="button" class="sb-chip" onClick={reset}><RotateCcwIcon />Reset</button></Show>
    </Tools>

    <div class="sb-workbench" data-pane={pane() ? "" : undefined}>
      <Show when={pane()}>
        <aside class="sb-measures" aria-label="Measures">
          <For each={[...against(), ...benchmarks()]}>{(group) =>
            <section class="sb-measure-group">
              <h3>{group.title}</h3>
              <ul><For each={group.items}>{(item) => measureRow(item, planColour(item.value))}</For></ul>
            </section>}</For>
        </aside>
      </Show>

      <section class="sb-workbench-main" aria-label="Chart">
        <Figure title={figureTitle()} source={figureSource()} legend={<div class="sb-legend">
          <For each={labs()}>{(lab) => <span><i data-dot="" style={{ background: lab.colour }} />{lab.label}</span>}</For>
          <Show when={flat() && !zAxis() && !higherIsBetter(xAxis()) && higherIsBetter(yAxis())} fallback={<Show when={agreement()} fallback={<span><i data-best="" />Best trade-off</span>}>{(trend) => <span><i data-line="" />Trend, {trend().label}</span>}</Show>}><span><i data-line="" />Best trade-offs</span></Show>
          <Show when={!flat() && me()?.mine.size}><span><i data-ring="" />In measured usage</span></Show></div>}>
        <div class="sb-figure-chart fill">
          <Show when={index()} fallback={<Skeleton />}>
            <Show when={items().length >= 2} fallback={<div class="sb-chart-empty">
              Fewer than two models have these measures.</div>}>
              <EChart option={chartOption} onClick={onClick} label="Models chart" api={setChartApi} />
            </Show>
          </Show>
          <Show when={is3d() && orbit()}>
            <div class="sb-camera" role="group" aria-label="Turn the chart">
              <For each={[["iso", "Angle"], ["front", "Front"], ["side", "Side"], ["top", "Top"]] as const}>{([v, name]) =>
                <button type="button" onClick={() => chartApi()?.snap({ ...VIEWS3D[v], distance: 245 })}>{name}</button>}</For>
            </div>
          </Show>
          <Show when={dragging()}>
            <div class="sb-dropzones">
              <Show when={isBenchmark(dragging()!)}><div class="sb-dropzone" data-zone="y" {...dropOn("y")}>Y</div></Show>
              <div class="sb-dropzone" data-zone="x" {...dropOn("x")}>X</div>
              <div class="sb-dropzone" data-zone="z" {...dropOn("z")}>Z</div>
            </div>
          </Show>
        </div>
        </Figure>

        <div class="sb-your-limits" aria-label="Limits">
          <For each={LIMITS()}>{(l) => {
            const value = () => limitValue(l.key);
            const pos = () => limitAt()[l.key] ?? (l.floor ? 0 : 1000);
            return <label class="sb-your-limit" data-set={value() !== null ? "" : undefined}>
              <span>{l.label}<b>{value() === null ? "Any" : fmtLimit(l.key, value()!)}</b></span>
              <input type="range" min="0" max="1000" value={pos()} style={{ "--at": `${pos() / 10}%` }} aria-label={l.label}
                onInput={(e) => setLimitAt({ ...limitAt(), [l.key]: Number(e.currentTarget.value) })} />
            </label>;
          }}</For>
          <div class="sb-fit">
            <Show when={limited()}>
              <Show when={fit()} fallback={<span>Nothing fits these limits.</span>}>{(row) =>
                <span>Best fit <b>{label(row().p)}</b> <span class="muted">
                  {[own().includes("cost") && Number.isFinite(row().p.observation.resources?.cost) ? price(row().p.observation.resources.cost) : null,
                    own().includes("time") && Number.isFinite(row().p.observation.resources?.time) ? duration(row().p.observation.resources.time) : null,
                    fmtScore(row().p.observation.score, meta()?.format)].filter(Boolean).join(" · ")}</span></span>}</Show>
              <button type="button" class="sb-chip" onClick={() => setLimitAt({})}>Clear</button>
            </Show>
            <Show when={compare().length}>
              <span class="sb-pinned"><For each={compare()}>{(row: any) =>
                <button type="button" class="sb-chip" title="Unpin" onClick={() => pin(row.p.entity.id)}><Swatch colour={lookOf(row.p.entity).colour} />{label(row.p)} · {fmtList(row)}</button>}</For></span>
            </Show>
          </div>
        </div>
      </section>
    </div>
  </Site>;
}

if (!moved) mount(() => <Models />);
