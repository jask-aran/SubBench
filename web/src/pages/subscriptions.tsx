import { createEffect, createMemo, createResource, createSignal, For, on, onCleanup, onMount, Show } from "solid-js";
import { Site, mount } from "../app/shell";
import { Section, Inset, Legend, Skeleton } from "../app/bits";
import { Figure, ShareMenu, Tools, type Shared } from "../app/figure";
import { EChart, type ChartApi, type Size } from "../app/echart";
import type { View as ChartView } from "../app/gestures";
import { optionPlans } from "../app/modelchart";
import { Picker, type PickGroup } from "../app/picker";
import { axisLook, fittedAxis, hoverHTML, optionValue, palette, tooltip, GRID, type ValueLine } from "../app/charts";
import { loadFrontier, loadReports, personal, productColors, poll, PROVIDER_NAME, type Reports } from "../app/data";
import { measuredPlans, planSeries } from "../app/plans";
import { Segmented, Swatch } from "../conduit/ui/controls";
import { SquareCheckIcon, SquareIcon } from "lucide-solid";
import { token } from "../app/tokens";
import { lookOf } from "../app/annotations";
// @ts-ignore
import { modelLabel } from "../lib/labels.js";
// @ts-ignore
import { money, range, plural, shortDate, dayMonth, integer, escapeHTML } from "../lib/format.js";
// @ts-ignore
import { summaryCards, visibleEstimates, valueLines, mixByWindow } from "../lib/value.js";
// @ts-ignore
import { activePromotion, promotionOf, usualFiveHour } from "../lib/plans.js";
// @ts-ignore
import { points as metricPoints, matchModel, sourceOf, sourceDate } from "../lib/frontier.js";

/*
 * Subscriptions, the home page: what each plan is worth, in two views. Latest is the best figure there is now: a card for
 * each plan, and the plans against a benchmark. Over time is how it got there: each limit's value, the models that used it,
 * and every confirmed window. The controls stand as they do on the Models page: the view and what to do with it in one
 * row, then what is plotted.
 */

type View = "week" | "dollar" | "cost" | "value";
const MEASURES: Array<{ value: "week" | "dollar" | "cost"; label: string }> = [
  { value: "week", label: "Tasks per week" }, { value: "dollar", label: "Tasks per dollar" }, { value: "cost", label: "Cost per task" },
];
type Limit = "weekly" | "five_hour";
const params = new URLSearchParams(location.search);

const fiveHourText = (limit: any) => {
  if (!limit) return "—";
  if (limit.state === "settled") return money(limit.row.estimate_usd);
  if (limit.state === "range") return range(limit.row);
  return "—";
};
const counted = (row: any) => row.machines ? plural(row.machines, "account") : `${plural(row.window_count, "window")} · ${plural(row.account_count, "account")}`;
const until = (iso: string) => new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const fiveHourTitle = (limit: any) => {
  if (limit?.state === "settled") return `${range(limit.row)} · ${counted(limit.row)}`;
  if (limit?.state === "range") return `${range(limit.row)} · not yet settled`;
  return "No settled 5-hour limit yet";
};

function Subscriptions() {
  const [reports, { refetch }] = createResource<Reports>(loadReports);
  const [index] = createResource(loadFrontier);
  // The reports poll with health: a push lands every half hour.
  poll(() => refetch());
  const history = () => reports()?.history;
  const me = createMemo(() => (index() ? personal(index()!, reports() ?? null) : null));
  const cards = createMemo(() => {
    const h = history() || {};
    return summaryCards(h.products || [], h.windows || [], h.products_likely || [], h.products_open || []);
  });
  const colours = createMemo(() => productColors(cards().map((c: any) => ({ name: c.name, provider: c.provider }))));
  const plans = createMemo(() => measuredPlans(me()?.products ?? [], history()?.windows ?? []));

  // One card per real plan, in provider then price order; scoped limits (Fable) sit inside their parent plan.
  const planSummaries = createMemo(() => {
    const all = plans();
    return all
      .filter((plan) => !plan.scope)
      .sort((a, b) => (PROVIDER_NAME[a.provider] ?? a.provider).localeCompare(PROVIDER_NAME[b.provider] ?? b.provider)
        || (b.monthly ?? 0) - (a.monthly ?? 0) || a.name.localeCompare(b.name))
      .map((plan) => {
        const card = me()?.products?.find((item: any) => item.card.name === plan.name)?.card
          ?? cards().find((c: any) => c.name === plan.name);
        const fiveHour = card?.limits?.find((limit: any) => limit.window.key === "five_hour");
        const weekly = card?.limits?.find((limit: any) => limit.window.key === "weekly");
        return {
          plan, fiveHour, usualFiveHour: usualFiveHour(history()?.windows ?? [], plan.name) as number | null, live: weekly?.live ?? null,
          scoped: all.filter((other) => other.scope && other.name.startsWith(`${plan.name} · `)),
        };
      });
  });

  // ---- the view
  const [view, setView] = createSignal<View>((["week", "dollar", "cost", "value"] as const).find((v) => v === params.get("view")) ?? "week");
  const overTime = () => view() === "value";
  // The measure to go back to from Over time.
  const [measure, setMeasure] = createSignal<"week" | "dollar" | "cost">(view() === "value" ? "week" : view() as "week");
  createEffect(() => { if (view() !== "value") setMeasure(view() as "week"); });
  const [lens, setLens] = createSignal(params.get("lens") || "aa-intelligence");
  const [limit, setLimit] = createSignal<Limit>(params.get("limit") === "five_hour" ? "five_hour" : "weekly");
  const [names, setNames] = createSignal(true);
  const [focus, setFocus] = createSignal<string | null>(null);
  const [api, setApi] = createSignal<ChartApi | null>(null);
  createEffect(() => api()?.focus(focus()));
  createEffect(() => {
    const q = new URLSearchParams({ ...(view() !== "week" ? { view: view() } : {}), ...(overTime() && limit() !== "weekly" ? { limit: limit() } : {}), ...(lens() !== "aa-intelligence" ? { lens: lens() } : {}) });
    window.history.replaceState(null, "", `${location.pathname}${q.size ? `?${q}` : ""}`);
  });
  const metric = () => index()?.metrics.get(lens()) as any;

  // Benchmarks a plan view can use: model benchmarks with a cost per task for at least one covered model.
  const lensGroups = createMemo<PickGroup[]>(() => {
    const ix = index();
    if (!ix) return [];
    const groups = new Map<string, any[]>();
    for (const m of ix.metrics.values() as Iterable<any>) {
      if (m.entity_type !== "model") continue;
      const n = (metricPoints(ix, m.id) as any[]).filter((p) => p.observation.resources?.cost > 0).length;
      if (n < 2) continue;
      (groups.get(m.group) ?? groups.set(m.group, []).get(m.group)!).push({ value: m.id, label: m.label, meta: String(n) });
    }
    return [...groups.entries()].map(([title, items]) => ({ title, items }));
  });
  const basis = measure;
  const series = createMemo(() => index() ? planSeries(plans(), metricPoints(index()!, lens()), { basis: basis(), metric: metric() }) : []);
  const scoreAxis = () => ({ title: metric()?.label ?? "Score", log: false, percent: metric()?.format === "percent", higherBetter: true });
  const planOption = (size: Size, view?: ChartView) => optionPlans({
    view, plans: series(), size, labels: names() && size.width > 640, basis: basis(),
    labelPlan: focus(),
    score: scoreAxis(),
  });

  const trend = createMemo(() => {
    const { gap, lines } = valueLines(history(), limit());
    // A limit inside a plan (Fable) is a part of its plan's value, so it is not a line beside it.
    return { gap, lines: (lines as any[]).filter((line) => !line.name.includes(" · ")).map((line): ValueLine => ({ name: line.name, provider: line.provider, colour: colours().get(line.name) ?? "var(--lab-other)",
      points: line.points.map(({ at, row, open, running }: any) => ({ x: at, y: row.estimate_usd, open,
        hover: hoverHTML(line.name, [[running ? "Ends" : limit() === "weekly" && !row.machines ? "Ended" : "Period", shortDate(running ? row.reset_key : row.completed_at ?? row.reset_key)], ["Value", money(row.estimate_usd)],
          row.machines || row.window_count ? ["Pooled", counted(row)] : ["Measured", `${Math.round(row.coverage_percent ?? 0)}% of the limit`]], running ? "still running" : open ? "not confirmed" : undefined) })) })) };
  });
  const valueOption = (size: Size, view?: ChartView) => optionValue({ ...trend(), size, view: view?.x });
  // The title is the two axes and nothing else, so it follows every choice.
  const title = () => overTime() ? `API equivalent value per ${limit() === "weekly" ? "week" : "5 hours"}`
    : `${metric()?.label ?? "Score"} vs ${MEASURES.find((m) => m.value === measure())!.label.toLowerCase()}`;
  const source = () => view() === "value" ? "Measured by SubBench" : `Scores and costs: ${sourceOf(metric())}${sourceDate(metric(), index()?.bundle?.sources) ? `, ${shortDate(sourceDate(metric(), index()!.bundle.sources))}` : ""}`;
  // What a picture of the chart holds: every plan at its full colour, whichever one the pointer is on.
  const shared = (): Shared => ({ title: title(), source: source(), option: overTime() ? (size) => valueOption(size)
    : (size) => optionPlans({ plans: series(), size, labels: names(), basis: basis(), score: scoreAxis() }) });
  const modelsHref = () => `/models/?price=plan&lens=${encodeURIComponent(lens())}`;

  const [shown, setShown] = createSignal(20);
  const estimates = createMemo(() => visibleEstimates(history()?.windows || []).slice().reverse()
    .filter((row: any) => limit() === "five_hour" ? row.window === "five_hour" : row.window !== "five_hour"));
  createEffect(on(limit, () => setShown(20), { defer: true }));
  const point = (name: string) => ({ onMouseEnter: () => setFocus(name), onMouseLeave: () => setFocus(null), onFocusIn: () => setFocus(name), onFocusOut: () => setFocus(null) });

  // The chart fills whatever viewport remains below the plan strip and stops above the fold.
  let figure!: HTMLElement;
  let chartHost!: HTMLDivElement;
  let above!: HTMLDivElement;
  const [chartHeight, setChartHeight] = createSignal<number | null>(null);
  const fitChart = () => {
    const scroller = chartHost?.closest(".sb-scroll");
    if (!scroller) return;
    const box = scroller.getBoundingClientRect(), host = chartHost.getBoundingClientRect();
    const below = figure.getBoundingClientRect().bottom - host.bottom;
    const edge = parseFloat(getComputedStyle(chartHost.closest(".sb-content")!).paddingTop);
    setChartHeight(Math.max(320, Math.round(box.height - (host.top - box.top + scroller.scrollTop) - below - edge)));
  };
  onMount(() => {
    fitChart();
    const observer = new ResizeObserver(fitChart);
    observer.observe(above);
    observer.observe(figure); // its legend comes and goes
    window.addEventListener("resize", fitChart);
    requestAnimationFrame(fitChart);
    onCleanup(() => { observer.disconnect(); window.removeEventListener("resize", fitChart); });
  });

  return <Site page="subscriptions">

    <div ref={above}>
      <Tools label="View" end={<>
        <Show when={!overTime()}><button type="button" class="sb-chip" aria-pressed={names()} onClick={() => setNames(!names())}><Show when={names()} fallback={<SquareIcon />}><SquareCheckIcon /></Show>Model names</button></Show>
        <ShareMenu shared={shared} /></>}>
        <Segmented label="View" size="sm" value={overTime() ? "value" : "latest"} onChange={(v) => setView(v === "value" ? "value" : measure())}
          options={[{ value: "latest", label: "Latest" }, { value: "value", label: "Over time" }]} />
      </Tools>
      <Tools label="Plotted">
        <Show when={!overTime()} fallback={<Segmented label="Limit" size="sm" value={limit()} onChange={setLimit}
          options={[{ value: "weekly", label: "Weekly limit" }, { value: "five_hour", label: "5-hour limit" }]} />}>
          <span class="sb-shelf"><b>Y</b><Picker value={lens()} groups={lensGroups()} onChoose={setLens} placeholder="Find a benchmark" title="Y axis" width="lg" /></span>
          <span class="sb-shelf"><b>X</b><Segmented label="X axis" size="sm" value={measure()} onChange={setView} options={MEASURES} /></span>
          <Show when={measure() === "cost"}><a class="sb-chip" href={modelsHref()}>Open in Models</a></Show>
        </Show>
      </Tools>
      <Show when={!overTime()}>
        <section class="sb-plan-strip" aria-label="Plans">
          <Show when={!reports.loading} fallback={<Skeleton height="9rem" />}>
            <Show when={planSummaries().length} fallback={<div class="sb-inset sb-note">{reports()?.error ? `Subscription data unavailable: ${reports()!.error}` : "Nothing measured yet"}</div>}>
              <For each={planSummaries()}>{(item) =>
                <article class="sb-inset sb-plan" data-focus={focus() === item.plan.name ? "" : undefined} tabindex="0" {...point(item.plan.name)}>
                  <header><h2><Swatch colour={item.plan.colour} />{item.plan.name}</h2>
                    <span>{item.plan.monthly ? `$${item.plan.monthly}/mo` : "Scoped limit"}</span></header>
                  <p class="sb-plan-value">{money(item.plan.value)}<Show when={item.plan.multiple}><span class="sb-badge">{item.plan.multiple! < 10 ? item.plan.multiple!.toFixed(1) : Math.round(item.plan.multiple!)}× price</span></Show></p>
                  <p title={item.plan.adjusted ? "Measured during a promotion and divided by its factor" : "The median of recent weeks, without weeks in a promotion"}>API equivalent value per week<Show when={item.plan.machines}>{(n) => <> · {plural(n(), "account")}</>}</Show></p>
                  <dl>
                    <div title={item.usualFiveHour ? "Usual value, without the promotion" : fiveHourTitle(item.fiveHour)}><dt>5 hours</dt><dd>{item.usualFiveHour ? money(item.usualFiveHour) : fiveHourText(item.fiveHour)}</dd></div>
                    <Show when={item.live}>{(live: any) =>
                      <div title={`${range(live())} · from the ${Math.round(live().covered_quota_percent ?? 0)}% of the limit measured so far`}><dt>This week, estimate</dt><dd>{money(live().estimate_usd)}</dd></div>}</Show>
                    <Show when={activePromotion(item.plan.provider)}>{(promotion) =>
                      <div class="sb-plan-promotion"><dt><a href={promotion().url} title={`${promotion().name}, until ${until(promotion().to)}`}>Holiday {promotion().factor}×, to {dayMonth(promotion().to)}</a></dt><dd>{money(item.plan.value * promotion().factor)}</dd></div>}</Show>
                    <For each={item.scoped}>{(other) =>
                      <div><dt><Swatch colour={other.colour} />{other.name.split(" · ").slice(1).join(" · ")} limit</dt><dd>{money(other.value)}</dd></div>}</For>
                  </dl>
                </article>}</For>
            </Show>
          </Show>
        </section>
      </Show>
    </div>
    <Figure ref={figure} title={title()} source={source()}
      legend={<><div class="sb-narrow"><Legend items={(overTime() ? trend().lines : series()).map((line) => ({ label: line.name, colour: line.colour, kind: "dot" as const }))} /></div>
        <Show when={overTime() && trend().lines.some((line) => line.points.some((q) => q.open))}><div class="sb-legend"><span><i data-ring="" />Not confirmed</span></div></Show></>}>
      <div class="sb-figure-chart" ref={chartHost} style={chartHeight() ? { height: `${chartHeight()}px` } : undefined}>
        <Show when={!reports.loading && index()} fallback={<Skeleton />}>
          <Show when={overTime() ? trend().lines.length : series().length} fallback={<div class="sb-chart-empty">{overTime() ? "No confirmed windows yet" : "No plan covers a model with a cost per task on this benchmark. Pick another."}</div>}>
            <EChart option={(size, view) => overTime() ? valueOption(size, view) : planOption(size, view)} zoom={overTime() ? "x" : "xy"} plotted={`${view()} ${lens()} ${limit()}`} api={setApi} label={title()} />
          </Show>
        </Show>
      </div>
    </Figure>

    <Show when={overTime()}>
    <Show when={!reports.loading && !index.loading} fallback={<Skeleton height="18rem" />}>
      <Show when={reports()?.models?.models?.length} fallback={<Section title="Model mix over time"><Inset><div class="sb-note">No model tokens reported yet.</div></Inset></Section>}>
        <MixOverTime limit={limit()} models={reports()!.models.models} labelOf={(model) => {
          const entity = index() ? matchModel(model, index()!.entities.model) : null;
          return modelLabel(entity?.label ?? model);
        }} />
      </Show>
    </Show>

    <Section title="Windows">
      <Inset flush>
        <div class="sb-table-wrap">
          <table class="sb-table">
            <Show when={estimates().length} fallback={<caption>No confirmed windows yet</caption>}>
              <thead><tr><th>Completed</th><th>Product</th><th class="num">API equivalent</th><th class="num">Measured</th></tr></thead>
              <tbody><For each={estimates().slice(0, shown())}>{(row: any) =>
                <tr>
                  <td>{shortDate(row.completed_at)}</td>
                  <td><span class="sb-keyed"><Swatch colour={colours().get(row.product)} />{row.product}<Show when={promotionOf(row)}>{(hit) => <span class="muted">{hit().promotion.name.toLowerCase()}, {hit().promotion.factor}×</span>}</Show></span></td>
                  <td class="num">{money(row.estimate_usd)}</td>
                  <td class="num">{row.machines ? plural(row.machines, "account") : Number.isFinite(row.coverage_percent) ? `${Math.round(row.coverage_percent)}% of the limit` : "—"}</td>
                </tr>}</For></tbody>
            </Show>
          </table>
        </div>
        <Show when={estimates().length > shown()}>
          <div class="sb-table-more"><button type="button" class="sb-chip" onClick={() => setShown(shown() + 40)}>Show {Math.min(40, estimates().length - shown())} more</button></div>
        </Show>
      </Inset>
    </Section>
    </Show>
  </Site>;
}

type MixProvider = "claude" | "codex";
type MixSpan = "8" | "12" | "26";

// Model mix over time for one subscription: 100% stacked bars per window, colour-keyed by model.
function MixOverTime(props: { limit: Limit; models: any[]; labelOf: (model: string) => string }) {
  const initial: MixProvider = props.models.some((row: any) => row.provider === "claude") ? "claude" : "codex";
  const [provider, setProvider] = createSignal<MixProvider>(initial);
  const [span, setSpan] = createSignal<MixSpan>("12");

  const clean = createMemo(() => (props.models || []).filter((row: any) =>
    row.resets_at && Number.isFinite(Date.parse(row.resets_at)) && Date.parse(row.resets_at) <= Date.now()
    && Number(row.total_tokens) > 0 && (row.provider === "claude" || row.provider === "codex")));
  const providerRows = createMemo(() => clean().filter((row: any) => row.provider === provider()));
  // Everyone's mix is per week only, and in percent.
  const machines = createMemo(() => Math.max(0, ...providerRows().map((row: any) => row.machines ?? 0)));
  const window = (): Limit => machines() ? "weekly" : props.limit;
  const mix = createMemo(() => mixByWindow(providerRows(), { provider: provider(), window: window(), limit: Number(span()) }));
  // What the shown windows used, largest first. A model under 1% is too thin to see, so it goes to "Other".
  const used = createMemo(() => {
    const totals = new Map<string, number>();
    for (const row of mix()) for (const part of row.parts) totals.set(part.model, (totals.get(part.model) || 0) + Number(part.tokens || 0));
    const all = [...totals.values()].reduce((sum, n) => sum + n, 0);
    return [...totals].map(([model, tokens]) => ({ model, share: tokens / all })).sort((a, b) => b.share - a.share);
  });
  const modelNames = createMemo(() => used().filter((row) => row.share >= 0.01).slice(0, 8).map((row) => row.model));
  const categoryOf = (model: string) => modelNames().includes(model) ? model : "Other";
  // The same shade as the model has on every other chart. A gap between the parts keeps near shades apart.
  const colourFor = (name: string) => name === "Other" ? token("--lab-other") : lookOf(name).colour;
  const categories = createMemo(() => {
    const present = new Set<string>();
    for (const row of mix()) for (const part of row.parts) present.add(categoryOf(part.model));
    return [...modelNames().filter((name) => present.has(name)), ...(present.has("Other") ? ["Other"] : [])];
  });

  const optionMix = (size: Size) => {
    // A week with no measurement keeps its place, empty, so the bars are true to the calendar.
    const WEEK = 7 * 86400000;
    const rows = mix().flatMap((row: any, i: number, all: any[]) => {
      const before = i ? Date.parse(all[i - 1].resets_at) : NaN, missed = window() === "weekly" ? Math.round((Date.parse(row.resets_at) - before) / WEEK) - 1 : 0;
      return [...Array.from({ length: missed > 0 ? missed : 0 }, (_, k) => ({ resets_at: new Date(before + (k + 1) * WEEK).toISOString(), total: 0, parts: [] })), row];
    });
    const cats = categories();
    const p = palette();
    const tilted = window() === "five_hour" || rows.length > 16;
    const tokensFor = (row: any, name: string) => row.parts.reduce((sum: number, part: any) =>
      sum + (categoryOf(part.model) === name ? Number(part.tokens || 0) : 0), 0);
    const series = cats.map((name) => ({
      name, type: "bar", stack: "mix", barMaxWidth: 76,
      data: rows.map((row: any) => row.total > 0 ? +(100 * tokensFor(row, name) / row.total).toFixed(2) : 0),
      itemStyle: { color: colourFor(name), borderColor: p.card, borderWidth: 1.5, borderRadius: name === cats[cats.length - 1] ? [3, 3, 0, 0] : 0 },
      // A part that is tall enough has its name in it, without the name of the lab.
      label: { show: !tilted && size.width / rows.length > 84 && name !== "Other", color: p.ink, fontFamily: p.sans, fontSize: 13, fontWeight: 600,
        formatter: (q: any) => q.value * (size.height - 44) / 100 >= 18 ? props.labelOf(name).replace(/^(Claude|Gemini) /, "").replace(/^GPT-/, "") : "" },
      emphasis: { focus: "series" },
    }));
    const labelDate = (iso: string) => {
      const date = new Date(iso);
      if (window() === "five_hour") return `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`;
      return dayMonth(iso);
    };
    const tooltipDate = (iso: string) => {
      const date = new Date(iso);
      if (window() === "five_hour") return `${shortDate(iso)} ${date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`;
      return shortDate(iso);
    };
    return {
      backgroundColor: "transparent", animationDuration: 250, textStyle: { fontFamily: p.sans },
      grid: { ...GRID, top: 12, bottom: tilted ? 72 : 32 },
      tooltip: {
        ...tooltip(p), trigger: "axis", axisPointer: { type: "shadow" },
        formatter: (params: any) => {
          const list = Array.isArray(params) ? params : [params];
          const row = rows[list[0]?.dataIndex];
          if (!row) return "";
          if (!row.total) return `<b>${escapeHTML(tooltipDate(row.resets_at))}</b><br>Not measured`;
          const parts = cats.map((name) => ({ name, label: name === "Other" ? "Other" : props.labelOf(name), tokens: tokensFor(row, name), colour: colourFor(name) }))
            .filter((part) => part.tokens > 0).sort((a, b) => b.tokens - a.tokens);
          return `<b>${escapeHTML(tooltipDate(row.resets_at))}</b>` + parts.map((part) =>
            `<br><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${part.colour};margin-right:6px"></span>${escapeHTML(part.label)}  <b>${(100 * part.tokens / row.total).toFixed(1)}%</b>${machines() ? "" : ` · ${integer(part.tokens)} tokens`}`).join("");
        },
      },
      xAxis: {
        type: "category", data: rows.map((row: any) => labelDate(row.resets_at)),
        ...axisLook("x", p), splitLine: { show: false },
        axisLabel: { ...axisLook("x", p).axisLabel, rotate: tilted ? 32 : 0 },
      },
      yAxis: { ...axisLook("y", p), type: "value", min: 0, max: 100, interval: 25, axisLabel: { ...axisLook("y", p).axisLabel, formatter: "{value}%" } },
      series,
    };
  };

  const title = () => `${provider() === "claude" ? "Claude Code" : "Codex"} model share per ${window() === "weekly" ? "week" : "5 hours"}`;
  const legend = () => categories().map((name) => ({ label: name === "Other" ? "Other" : props.labelOf(name), colour: colourFor(name) }));
  const source = "Measured by SubBench";

  return <section class="sb-section" aria-label="Model mix over time">
    <Tools label="Model mix" end={<ShareMenu shared={() => ({ title: title(), source, legend: legend(), option: optionMix })} />}>
      <Segmented label="Subscription" size="sm" value={provider()} onChange={(v) => setProvider(v)}
        options={[{ value: "claude", label: "Claude Code" }, { value: "codex", label: "Codex" }]} />
      <Segmented label="How many windows" size="sm" value={span()} onChange={(v) => setSpan(v)}
        options={(["8", "12", "26"] as const).map((n) => ({ value: n, label: `Last ${n}` }))} />
    </Tools>
    <Figure title={title()} source={source} legend={<Legend items={legend().map((item) => ({ ...item, kind: "dot" as const }))} />}>
      <div class="sb-figure-chart short">
        <Show when={mix().length} fallback={<div class="sb-chart-empty">No model tokens reported yet</div>}>
          <EChart option={optionMix} label={title()} />
        </Show>
      </div>
    </Figure>
  </section>;
}

mount(() => <Subscriptions />);
