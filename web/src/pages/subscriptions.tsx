import { createEffect, createMemo, createResource, createSignal, For, on, onCleanup, onMount, Show } from "solid-js";
import { Site, mount } from "../app/shell";
import { Section, Inset, Legend, Skeleton } from "../app/bits";
import { Figure, ShareMenu, Tools, type Shared } from "../app/figure";
import { EChart, type ChartApi, type Size } from "../app/echart";
import type { View as ChartView } from "../app/gestures";
import { modelKeys, optionPlans } from "../app/modelchart";
import { Picker, type PickGroup } from "../app/picker";
import { axisLook, fittedAxis, hoverHTML, optionValue, palette, tooltip, GRID, type ValueLine } from "../app/charts";
import { loadFrontier, loadReports, personal, productColors, poll, PROVIDER_NAME, type Reports } from "../app/data";
import { measuredPlans, planSeries, weekPrice } from "../app/plans";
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
import { activePromotion, monthValue, ordinaryValue, promotionIn, usualFiveHour, valueMultiple } from "../lib/plans.js";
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
/** What Over time plots: a plan's value, the value against the plan's price, or the models that one tool's use went to. */
type Trend = "value" | "multiple" | "claude" | "codex";
const TRENDS: PickGroup[] = [
  { title: "Value", items: [{ value: "value", label: "API equivalent value" }, { value: "multiple", label: "Value as a multiple of price" }] },
  { title: "Model share", items: [{ value: "claude", label: "Claude Code model share" }, { value: "codex", label: "Codex model share" }] },
];
const trendLabel = (trend: Trend) => TRENDS.flatMap((group) => group.items).find((item) => item.value === trend)!.label;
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

/** How many times its price a plan is worth. */
const factor = (multiple: number) => `${multiple < 9.95 ? multiple.toFixed(1) : Math.round(multiple)}×`;
const signed = (change: number) => { const n = Math.round(change * 100); return `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n)}%`; };
const times = (multiple: number) => `${factor(multiple)} price`;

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
  const [plotted, setPlotted] = createSignal<Trend>((["value", "multiple", "claude", "codex"] as const).find((v) => v === params.get("y")) ?? "value");
  const [span, setSpan] = createSignal("12");
  const shares = () => plotted() === "claude" || plotted() === "codex";
  const [names, setNames] = createSignal(true);
  const [focus, setFocus] = createSignal<string | null>(null);
  const [api, setApi] = createSignal<ChartApi | null>(null);
  createEffect(() => api()?.focus(focus()));
  createEffect(() => {
    const q = new URLSearchParams({ ...(view() !== "week" ? { view: view() } : {}), ...(overTime() && plotted() !== "value" ? { y: plotted() } : {}), ...(overTime() && limit() !== "weekly" ? { limit: limit() } : {}), ...(lens() !== "aa-intelligence" ? { lens: lens() } : {}) });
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
  // The dotted lines: what a plan gets while its provider's promotion runs.
  const promotions = () => [...new Set(plans().map((plan) => activePromotion(plan.provider)))].filter(Boolean)
    .map((promotion: any) => ({ label: `Holiday ${promotion.factor}×, to ${dayMonth(promotion.to)}`, provider: promotion.provider }));
  const planLegend = () => [...modelKeys(series().flatMap((line) => line.points.filter((q) => q.best))),
    ...promotions().map(({ label }) => ({ label, colour: "var(--chart-text)", kind: "dotted" as const }))];
  const planOption = (size: Size, view?: ChartView) => optionPlans({
    view, plans: series(), size, labels: names() && size.width > 640, basis: basis(),
    labelPlan: focus(),
    score: scoreAxis(),
  });

  const trend = createMemo(() => {
    const { gap, lines } = valueLines(history(), limit());
    const multiple = plotted() === "multiple";
    // A limit inside a plan (Fable) is a part of its plan's value, so it is not a line beside it.
    return { gap, lines: (lines as any[]).filter((line) => !line.name.includes(" · ") && (!multiple || valueMultiple(line.name, 1))).map((line): ValueLine => ({ name: line.name, provider: line.provider, colour: colours().get(line.name) ?? "var(--lab-other)",
      points: line.points.map(({ at, row, open, running }: any) => ({ x: at, y: multiple ? valueMultiple(line.name, row.estimate_usd) : row.estimate_usd, open,
        hover: hoverHTML(line.name, [[running ? "Ends" : limit() === "weekly" && !row.machines ? "Ended" : "Period", shortDate(running ? row.reset_key : row.completed_at ?? row.reset_key)], ["Value", money(row.estimate_usd)],
          ...(limit() === "weekly" && valueMultiple(line.name, 1) ? [["Times its price", factor(valueMultiple(line.name, row.estimate_usd))] as [string, string]] : []),
          row.machines || row.window_count ? ["Pooled", counted(row)] : ["Measured", `${Math.round(row.coverage_percent ?? 0)}% of the limit`]], running ? "still running" : open ? "not confirmed" : undefined) })) })) };
  });
  const valueOption = (size: Size, view?: ChartView) => optionValue({ ...trend(), size, view: view?.x, format: plotted() === "multiple" ? factor : (v) => `$${integer(v)}` });

  // Each plan's history in figures. It leads with the same usual value as Latest. Then its newest confirmed value, as
  // measured, and its extremes. The change is between the two newest ones that a promotion does not distort.
  const histories = createMemo(() => {
    const lines = valueLines(history(), limit()).lines as any[];
    return planSummaries().flatMap(({ plan, usualFiveHour, fiveHour }) => {
      const points = (lines.find((line) => line.name === plan.name)?.points ?? []).filter((q: any) => !q.open);
      if (!points.length) return [];
      const at = (q: any) => ({ value: q.row.estimate_usd as number, date: q.row.completed_at as string, promotion: promotionIn(q.row) });
      const byValue = [...points].sort((a: any, b: any) => a.row.estimate_usd - b.row.estimate_usd);
      const last = at(points.at(-1)), [before, newest] = points.filter((q: any) => ordinaryValue(q.row) !== null).slice(-2);
      const usual = limit() === "weekly" ? plan.value : usualFiveHour ?? (fiveHour?.state === "settled" ? fiveHour.row.estimate_usd as number : last.value);
      return [{ plan, count: points.length, usual, last, change: newest ? ordinaryValue(newest.row)! / ordinaryValue(before.row)! - 1 : null, before: before && at(before), newest: newest && at(newest), low: at(byValue[0]), high: at(byValue.at(-1)) }];
    });
  });

  const mix = modelMix({
    provider: () => plotted() === "codex" ? "codex" : "claude", limit, span: () => Number(span()), models: () => reports()?.models?.models ?? [],
    labelOf: (model) => modelLabel((index() ? matchModel(model, index()!.entities.model) : null)?.label ?? model),
  });
  const period = () => (shares() ? mix.window() : limit()) === "weekly" ? "week" : "5 hours";
  // The title is the two axes and nothing else, so it follows every choice.
  const title = () => overTime() ? `${trendLabel(plotted())} per ${period()}`
    : `${metric()?.label ?? "Score"} vs ${MEASURES.find((m) => m.value === measure())!.label.toLowerCase()}`;
  const source = () => view() === "value" ? "Measured by SubBench" : `Scores and costs: ${sourceOf(metric())}${sourceDate(metric(), index()?.bundle?.sources) ? `, ${shortDate(sourceDate(metric(), index()!.bundle.sources))}` : ""}`;
  // What a picture of the chart holds: every plan at its full colour, whichever one the pointer is on.
  const shared = (): Shared => overTime() && shares() ? { title: title(), source: source(), legend: mix.legend(), option: mix.option } : ({ title: title(), source: source(), legend: overTime() ? undefined : planLegend(), option: overTime() ? (size) => valueOption(size)
    : (size) => optionPlans({ plans: series(), size, labels: names(), basis: basis(), score: scoreAxis() }) });
  const modelsHref = () => `/models/?price=plan&lens=${encodeURIComponent(lens())}`;

  const [shown, setShown] = createSignal(20);
  const estimates = createMemo(() => visibleEstimates(history()?.windows || []).slice().reverse()
    .filter((row: any) => limit() === "five_hour" ? row.window === "five_hour" : row.window !== "five_hour"));
  createEffect(on(limit, () => setShown(20), { defer: true }));
  // The model with the most tokens in each limit, by the provider and the moment it ended.
  const topModels = createMemo(() => {
    const byLimit = new Map<string, any[]>();
    for (const row of reports()?.models?.models ?? []) {
      const key = `${row.provider} ${row.window} ${Date.parse(row.resets_at)}`;
      (byLimit.get(key) ?? byLimit.set(key, []).get(key)!).push(row);
    }
    return byLimit;
  });
  const topModel = (row: any) => {
    const rows = topModels().get(`${row.provider} ${row.window} ${Date.parse(row.reset_key)}`);
    if (!rows?.length) return null;
    const total = rows.reduce((sum, item) => sum + Number(item.total_tokens || 0), 0), top = rows.reduce((a, b) => Number(b.total_tokens) > Number(a.total_tokens) ? b : a);
    return total > 0 ? `${modelLabel((index() ? matchModel(top.model, index()!.entities.model) : null)?.label ?? top.model)}, ${Math.round(100 * top.total_tokens / total)}%` : null;
  };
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
        <Show when={!overTime()} fallback={<>
          <span class="sb-shelf"><b>Y</b><Picker value={plotted()} groups={TRENDS} onChoose={(v) => { setPlotted(v as Trend); if (v === "multiple") setLimit("weekly"); }} title="Y axis" width="lg" /></span>
          <span class="sb-shelf"><b>Per</b><Picker value={shares() ? mix.window() : limit()} groups={[{ title: "Limit", items: [{ value: "weekly", label: "Week" }, ...(plotted() === "multiple" || (shares() && mix.pooled()) ? [] : [{ value: "five_hour", label: "5 hours" }])] }]} onChoose={(v) => setLimit(v as Limit)} title="Limit" width="md" /></span>
          <Show when={shares()}><Picker value={span()} groups={[{ title: "Shown", items: ["8", "12", "26"].map((n) => ({ value: n, label: `Last ${n}` })) }]} onChoose={setSpan} title="Shown" width="md" /></Show></>}>
          <span class="sb-shelf"><b>Y</b><Picker value={lens()} groups={lensGroups()} onChoose={setLens} placeholder="Find a benchmark" title="Y axis" width="lg" /></span>
          <span class="sb-shelf"><b>X</b><Picker value={measure()} groups={[{ title: "Measure", items: MEASURES }]} onChoose={(v) => setView(v as View)} title="X axis" width="md" /></span>
          <Show when={measure() === "cost"}><a class="sb-chip" href={modelsHref()}>Open in Models</a></Show>
        </Show>
      </Tools>
      <Show when={overTime() && histories().length}>
        <section class="sb-plan-strip" aria-label="Plans over time">
          <For each={histories()}>{(item) =>
            <article class="sb-inset sb-plan" data-focus={focus() === item.plan.name ? "" : undefined} tabindex="0" {...point(item.plan.name)}>
              <header><h2><Swatch colour={item.plan.colour} />{item.plan.name}</h2><span>{plural(item.count, limit() === "weekly" ? "limit" : "day")} measured</span></header>
              <div class="sb-plan-body">
                <div class="sb-plan-lead">
                  <p class="sb-plan-value"><span>{money(item.usual)}<small>{limit() === "weekly" ? "/week" : "/5 hours"}</small></span><Show when={item.change !== null}><span class="sb-badge" title={`${shortDate(item.newest!.date)} against ${shortDate(item.before!.date)}, without the promotion`}>{signed(item.change!)} since {dayMonth(item.before!.date)}</span></Show></p>
                  <p>Measured {dayMonth(item.last.date)}<Show when={item.last.promotion}>{(hit) => <>, {hit().whole ? "" : "partly "}holiday {hit().promotion.factor}×</>}</Show> <b>{money(item.last.value)}</b></p>
                </div>
                <dl>
                  <div data-at="now"><dt>Lowest, {dayMonth(item.low.date)}</dt><dd>{money(item.low.value)}</dd></div>
                  <div data-at="end"><dt>Highest, {dayMonth(item.high.date)}</dt><dd>{money(item.high.value)}</dd></div>
                </dl>
              </div>
            </article>}</For>
        </section>
      </Show>
      <Show when={!overTime()}>
        <section class="sb-plan-strip" aria-label="Plans">
          <Show when={!reports.loading} fallback={<Skeleton height="9rem" />}>
            <Show when={planSummaries().length} fallback={<div class="sb-inset sb-note">{reports()?.error ? `Subscription data unavailable: ${reports()!.error}` : "Nothing measured yet"}</div>}>
              <For each={planSummaries()}>{(item) =>
                <article class="sb-inset sb-plan" data-focus={focus() === item.plan.name ? "" : undefined} tabindex="0" {...point(item.plan.name)}>
                  <header><h2><Swatch colour={item.plan.colour} />{item.plan.name}</h2>
                    <span>{item.plan.monthly ? `${money(weekPrice(item.plan)!)}/wk · $${item.plan.monthly}/mo` : "Scoped limit"}</span></header>
                  {/* Every card has the same places, so a figure that is not there yet shows a dash and the rest stays in line. */}
                  <div class="sb-plan-body">
                    <div class="sb-plan-lead">
                      <p class="sb-plan-value"><span>{money(item.plan.value)}<small>/week</small></span><Show when={item.plan.multiple}><span class="sb-badge">{times(item.plan.multiple!)}</span></Show></p>
                      <p title={item.plan.adjusted ? "Measured during a promotion and divided by its factor" : "The median of recent weeks, without weeks in a promotion"}>API equivalent value<Show when={item.plan.machines}>{(n) => <> · {plural(n(), "account")}</>}</Show></p>
                    </div>
                    <dl>
                      <div data-at="hours" title={item.usualFiveHour ? "Usual value, without the promotion" : fiveHourTitle(item.fiveHour)}><dt>5 hours</dt><dd>{item.usualFiveHour ? money(item.usualFiveHour) : fiveHourText(item.fiveHour)}</dd></div>
                      <div data-at="month" title="The value per week × 52 ÷ 12"><dt>Month</dt><dd>{money(monthValue(item.plan.value))}</dd></div>
                      <div data-at="now" title={item.live ? `${range(item.live)} · from the ${Math.round(item.live.covered_quota_percent ?? 0)}% of the limit measured so far` : "Nothing measured this week yet"}><dt>This week</dt><dd>{item.live ? `≈ ${money(item.live.estimate_usd)}` : "—"}</dd></div>
                      <Show when={activePromotion(item.plan.provider)}>{(promotion) =>
                        <div data-at="promotion"><dt><a href={promotion().url} title={`${promotion().name}, until ${until(promotion().to)}`}>Holiday {promotion().factor}×, to {dayMonth(promotion().to)}</a></dt><dd>{money(item.plan.value * promotion().factor)}<Show when={item.plan.multiple}><span class="sb-badge">{times(item.plan.multiple! * promotion().factor)}</span></Show></dd></div>}</Show>
                      <For each={item.scoped}>{(other) =>
                        <div data-at="scoped"><dt><Swatch colour={other.colour} />{other.name.split(" · ").slice(1).join(" · ")} limit</dt><dd>{money(other.value)}</dd></div>}</For>
                    </dl>
                  </div>
                </article>}</For>
            </Show>
          </Show>
        </section>
      </Show>
    </div>
    <Figure ref={figure} title={title()} source={source()}
      legend={overTime() && shares() ? <Legend items={mix.legend().map((item) => ({ ...item, kind: "dot" as const }))} /> : <><div class="sb-narrow"><Legend items={(overTime() ? trend().lines : series()).map((line) => ({ label: line.name, colour: line.colour, kind: "dot" as const }))} /></div>
        <Show when={!overTime()}><Legend items={planLegend()} /></Show>
        <Show when={overTime() && trend().lines.some((line) => line.points.some((q) => q.open))}><div class="sb-legend"><span><i data-ring="" />Not confirmed</span></div></Show></>}>
      <div class="sb-figure-chart" ref={chartHost} style={chartHeight() ? { height: `${chartHeight()}px` } : undefined}>
        <Show when={!reports.loading && index()} fallback={<Skeleton />}>
          <Show when={!(overTime() && shares())} fallback={<Show when={mix.rows().length} fallback={<div class="sb-chart-empty">No model tokens reported yet</div>}><EChart option={mix.option} label={title()} /></Show>}>
            <Show when={overTime() ? trend().lines.length : series().length} fallback={<div class="sb-chart-empty">{overTime() ? "No confirmed windows yet" : "No plan covers a model with a cost per task on this benchmark. Pick another."}</div>}>
              <EChart option={(size, view) => overTime() ? valueOption(size, view) : planOption(size, view)} zoom={overTime() ? "x" : "xy"} plotted={`${view()} ${lens()} ${limit()} ${plotted()}`} api={setApi} label={title()} />
            </Show>
          </Show>
        </Show>
      </div>
    </Figure>

    <Show when={overTime()}>
    <Section title="Windows">
      <Inset flush>
        <div class="sb-table-wrap">
          <table class="sb-table">
            <Show when={estimates().length} fallback={<caption>No confirmed windows yet</caption>}>
              <thead><tr><th>Completed</th><th>Product</th><th class="num">API equivalent</th><Show when={limit() === "weekly"}><th class="num">Times its price</th></Show><th>Most used model</th><th class="num">Measured</th></tr></thead>
              <tbody><For each={estimates().slice(0, shown())}>{(row: any) =>
                <tr>
                  <td>{shortDate(row.completed_at)}</td>
                  <td><span class="sb-keyed"><Swatch colour={colours().get(row.product)} />{row.product}<Show when={promotionIn(row)}>{(hit) => <span class="muted">{hit().whole ? "" : "partly "}{hit().promotion.name.toLowerCase()}, {hit().promotion.factor}×</span>}</Show></span></td>
                  <td class="num">{money(row.estimate_usd)}</td>
                  <Show when={limit() === "weekly"}><td class="num">{valueMultiple(row.product, 1) ? factor(valueMultiple(row.product, row.estimate_usd)) : "—"}</td></Show>
                  <td>{topModel(row) ?? "—"}</td>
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

// The share of each model in one tool's use, as 100% stacked bars per limit, keyed by the model's colour.
function modelMix(o: { provider: () => "claude" | "codex"; limit: () => Limit; span: () => number; models: () => any[]; labelOf: (model: string) => string }) {
  const clean = createMemo(() => o.models().filter((row: any) =>
    row.resets_at && Number.isFinite(Date.parse(row.resets_at)) && Date.parse(row.resets_at) <= Date.now()
    && Number(row.total_tokens) > 0 && (row.provider === "claude" || row.provider === "codex")));
  const providerRows = createMemo(() => clean().filter((row: any) => row.provider === o.provider()));
  // Everyone's mix is per week only, and in percent.
  const machines = createMemo(() => Math.max(0, ...providerRows().map((row: any) => row.machines ?? 0)));
  const window = (): Limit => machines() ? "weekly" : o.limit();
  const mix = createMemo(() => mixByWindow(providerRows(), { provider: o.provider(), window: window(), limit: o.span() }));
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
        formatter: (q: any) => q.value * (size.height - 44) / 100 >= 18 ? o.labelOf(name).replace(/^(Claude|Gemini) /, "").replace(/^GPT-/, "") : "" },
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
          const parts = cats.map((name) => ({ name, label: name === "Other" ? "Other" : o.labelOf(name), tokens: tokensFor(row, name), colour: colourFor(name) }))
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

  const legend = () => categories().map((name) => ({ label: name === "Other" ? "Other" : o.labelOf(name), colour: colourFor(name) }));
  return { option: optionMix, legend, rows: mix, window, pooled: () => machines() > 0 };
}

mount(() => <Subscriptions />);
