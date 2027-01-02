import { createEffect, createMemo, createResource, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { Site, mount } from "../app/shell";
import { Section, Inset, Legend, Skeleton } from "../app/bits";
import { Figure, ShareMenu, Tools, type Shared } from "../app/figure";
import { EChart, type ChartApi, type Size } from "../app/echart";
import { optionPlans } from "../app/modelchart";
import { Picker, type PickGroup } from "../app/picker";
import { axisLook, fittedAxis, hoverHTML, optionValue, palette, tooltip, GRID, type ValueLine } from "../app/charts";
import { loadFrontier, loadReports, personal, productColors, poll, PROVIDER_NAME, type Reports } from "../app/data";
import { measuredPlans, planSeries } from "../app/plans";
import { Segmented, Swatch } from "../conduit/ui/controls";
import { SquareCheckIcon, SquareIcon } from "lucide-solid";
import { token } from "../app/tokens";
// @ts-ignore
import { money, range, plural, shortDate, dayMonth, integer, escapeHTML } from "../lib/format.js";
// @ts-ignore
import { summaryCards, visibleEstimates, trendPoints, mixByWindow, windowLabel } from "../lib/value.js";
// @ts-ignore
import { activePromotion, promotionOf, usualFiveHour } from "../lib/plans.js";
// @ts-ignore
import { points as metricPoints, matchModel, sourceOf } from "../lib/frontier.js";

/*
 * Subscriptions, the home page: what each plan is worth. A compact plan strip puts each plan's typical weekly value,
 * value multiple and 5-hour value at a glance. Below, the large chart composes views from the Models page and sees
 * them through the plans: tasks a week, tasks per dollar, and value over time. Pointing at a plan anywhere brings
 * its line forward. Model mix over time and the confirmed-window table sit below the chart; collector checks live
 * outside this page.
 */

type View = "week" | "dollar" | "value";
const VIEWS: Array<{ id: View; tab: string; title: string }> = [
  { id: "week", tab: "Tasks a week", title: "How many tasks each plan pays for in a week" },
  { id: "dollar", tab: "Tasks per dollar", title: "How many tasks a week each dollar pays for" },
  { id: "value", tab: "Value over time", title: "What one full limit is worth at API prices" },
];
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
  const [view, setView] = createSignal<View>((VIEWS.find((v) => v.id === params.get("view"))?.id) ?? "week");
  const [lens, setLens] = createSignal(params.get("lens") || "aa-intelligence");
  const [trendWindow, setTrendWindow] = createSignal<"weekly" | "five_hour">("weekly");
  const [names, setNames] = createSignal(true);
  const [focus, setFocus] = createSignal<string | null>(null);
  const [api, setApi] = createSignal<ChartApi | null>(null);
  createEffect(() => api()?.focus(focus()));
  createEffect(() => {
    const q = new URLSearchParams({ ...(view() !== "week" ? { view: view() } : {}), ...(lens() !== "aa-intelligence" ? { lens: lens() } : {}) });
    window.history.replaceState(null, "", `${location.pathname}${q.size ? `?${q}` : ""}`);
  });
  const asked = () => VIEWS.find((v) => v.id === view())!;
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
  const series = createMemo(() => index() ? planSeries(plans(), metricPoints(index()!, lens()), { perDollar: view() === "dollar", metric: metric() }) : []);
  const scoreAxis = () => ({ title: metric()?.label ?? "Score", log: false, percent: metric()?.format === "percent", higherBetter: true });
  const planOption = (size: Size) => optionPlans({
    plans: series(), size, labels: names() && size.width > 640, perDollar: view() === "dollar",
    labelPlan: focus(),
    score: scoreAxis(),
  });

  const valueLinesOf = (window: string): ValueLine[] => {
    const pts = trendPoints(history()?.product_series).filter((row: any) => row.window === window);
    return ([...new Set(pts.map((row: any) => row.product))] as string[]).map((name) => ({
      name, colour: colours().get(name) ?? "var(--series-1)", provider: pts.find((row: any) => row.product === name)?.provider,
      points: pts.filter((row: any) => row.product === name).map((row: any) => ({ x: row.completed_ms, y: row.estimate_usd,
        hover: hoverHTML(name, [["Period", shortDate(row.completed_at)], ["Value", money(row.estimate_usd)], ["Pooled", counted(row)]]) })),
    }));
  };
  const trend = createMemo(() => valueLinesOf(trendWindow()));
  const valueOption = (size: Size) => optionValue({ lines: trend(), size });
  const note = () => {
    const benchmark = metric()?.label ?? "the benchmark";
    return view() === "value" ? `The median ${trendWindow() === "weekly" ? "weekly" : "5-hour"} limit of each plan, pooled across accounts.`
      : view() === "dollar" ? `Score on ${benchmark} against the tasks a week for each dollar of the plan's price. Each line joins the plan's best models.`
      : `Score on ${benchmark} against the tasks that one weekly limit pays for at API prices. Each line joins the plan's best models.`;
  };
  const source = () => view() === "value" ? "Measured by SubBench" : `Scores and costs: ${sourceOf(metric())}`;
  // What a picture of the chart holds: every plan at its full colour, whichever one the pointer is on.
  const shared = (): Shared => ({ title: asked().title, note: note(), source: source(), option: view() === "value" ? valueOption
    : (size) => optionPlans({ plans: series(), size, labels: names(), perDollar: view() === "dollar", score: scoreAxis() }) });
  const modelsHref = () => `/models/?view=plans${view() === "dollar" ? "&basis=dollar" : ""}&lens=${encodeURIComponent(lens())}`;

  const [limitFilter, setLimitFilter] = createSignal<"weekly" | "five_hour" | "all">("weekly");
  const [shown, setShown] = createSignal(20);
  const estimates = createMemo(() => visibleEstimates(history()?.windows || []).slice().reverse()
    .filter((row: any) => limitFilter() === "all" || row.window === limitFilter()));
  const point = (name: string) => ({ onMouseEnter: () => setFocus(name), onMouseLeave: () => setFocus(null), onFocusIn: () => setFocus(name), onFocusOut: () => setFocus(null) });

  // The chart fills whatever viewport remains below the plan strip and stops above the fold.
  let figure!: HTMLElement;
  let chartHost!: HTMLDivElement;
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
    const strip = document.querySelector(".sb-plan-strip");
    const observer = new ResizeObserver(fitChart);
    if (strip) observer.observe(strip);
    window.addEventListener("resize", fitChart);
    requestAnimationFrame(fitChart);
    onCleanup(() => { observer.disconnect(); window.removeEventListener("resize", fitChart); });
  });

  return <Site page="subscriptions">

    <section class="sb-plan-strip" aria-label="Plans">
      <Show when={!reports.loading} fallback={<Skeleton height="9rem" />}>
        <Show when={planSummaries().length} fallback={<div class="sb-inset sb-note">{reports()?.error ? `Subscription data unavailable: ${reports()!.error}` : "Nothing measured yet"}</div>}>
          <For each={planSummaries()}>{(item) =>
            <article class="sb-inset sb-plan" data-focus={focus() === item.plan.name ? "" : undefined} tabindex="0" {...point(item.plan.name)}>
              <header><h2><Swatch colour={item.plan.colour} />{item.plan.name}</h2>
                <span>{item.plan.monthly ? `$${item.plan.monthly} a month` : "Scoped limit"}</span></header>
              <p class="sb-plan-value">{money(item.plan.value)}</p>
              <p title={item.plan.adjusted ? "Measured during a promotion and divided by its factor, at public API prices" : item.plan.weeks === 1 ? "The only usual week measured in the last 35 days, at public API prices" : "The median week, at public API prices, without weeks in a promotion"}>of API use in {item.plan.adjusted || item.plan.weeks !== 1 ? "a usual week" : "the last usual week"}<Show when={item.plan.multiple}>, <b>{item.plan.multiple! < 10 ? item.plan.multiple!.toFixed(1) : Math.round(item.plan.multiple!)}× the price</b></Show>
                <Show when={item.plan.machines}>{(n) => <span title="The median of every account that shares its figures"> · {plural(n(), "account")}</span>}</Show></p>
              <Show when={activePromotion(item.plan.provider)}>{(promotion) =>
                <p class="sb-plan-promotion"><a href={promotion().url} title="What the provider says about it">{promotion().name}</a>: {promotion().factor}× until {until(promotion().to)}, about <b>{money(item.plan.value * promotion().factor)}</b> a week</p>}</Show>
              <dl>
                <div title={item.usualFiveHour ? "Usual value, without the promotion" : fiveHourTitle(item.fiveHour)}><dt>5-hour limit</dt><dd>{item.usualFiveHour ? money(item.usualFiveHour) : fiveHourText(item.fiveHour)}</dd></div>
                <Show when={item.live}>{(live: any) =>
                  <div title={`${range(live())} · from the ${Math.round(live().covered_quota_percent ?? 0)}% of the limit measured so far`}><dt>This week, {Math.round(live().covered_quota_percent ?? 0)}% measured</dt><dd>{money(live().estimate_usd)}</dd></div>}</Show>
                <For each={item.scoped}>{(other) =>
                  <div title="A separate weekly limit inside this plan"><dt><Swatch colour={other.colour} />{other.name.split(" · ").slice(1).join(" · ")} limit</dt><dd>{money(other.value)}</dd></div>}</For>
              </dl>
            </article>}</For>
        </Show>
      </Show>
    </section>

    <Tools label="Chart" end={<>
      <Show when={view() !== "value"}><a class="sb-chip" href={modelsHref()} title="Open this chart in Models, to add measures, limits and filters">Open in Models</a></Show>
      <ShareMenu shared={shared} /></>}>
      <Segmented label="View" size="sm" value={view()} onChange={setView} options={VIEWS.map((v) => ({ value: v.id, label: v.tab }))} />
      <Show when={view() !== "value"} fallback={<Segmented label="Limit" size="sm" value={trendWindow()} onChange={setTrendWindow}
        options={[{ value: "weekly", label: "Weekly" }, { value: "five_hour", label: "5-hour" }]} />}>
        <Picker value={lens()} groups={lensGroups()} onChoose={setLens} placeholder="Find a benchmark" title="Benchmark" width="lg" />
        <button type="button" class="sb-chip" aria-pressed={names()} onClick={() => setNames(!names())}><Show when={names()} fallback={<SquareIcon />}><SquareCheckIcon /></Show>Model names</button>
      </Show>
    </Tools>
    <Figure ref={figure} title={asked().title} note={note()} source={source()}
      legend={<div class="sb-narrow"><Legend items={(view() === "value" ? trend() : series()).map((line) => ({ label: line.name, colour: line.colour, kind: "dot" as const }))} /></div>}>
      <div class="sb-figure-chart" ref={chartHost} style={chartHeight() ? { height: `${chartHeight()}px` } : undefined}>
        <Show when={!reports.loading && index()} fallback={<Skeleton />}>
          <Show when={view() === "value" ? trend().length : series().length} fallback={<div class="sb-chart-empty">{view() === "value" ? "No confirmed windows yet" : "No plan covers a model with a cost per task on this benchmark. Pick another."}</div>}>
            <EChart option={(size) => view() === "value" ? valueOption(size) : planOption(size)} api={setApi} label={asked().title} />
          </Show>
        </Show>
      </div>
    </Figure>

    <Show when={!reports.loading} fallback={<Skeleton height="18rem" />}>
      <Show when={reports()?.models?.models?.length} fallback={<Section title="Model mix over time"><Inset><div class="sb-note">No model tokens reported yet.</div></Inset></Section>}>
        <MixOverTime models={reports()!.models.models} labelOf={(model) => {
          const entity = index() ? matchModel(model, index()!.entities.model) : null;
          return entity?.label ?? model;
        }} />
      </Show>
    </Show>

    <Section title="Windows"
      tools={<Segmented label="Limit" size="sm" value={limitFilter()} onChange={(v) => { setLimitFilter(v); setShown(20); }}
        options={[{ value: "weekly", label: "Weekly" }, { value: "five_hour", label: "5-hour" }, { value: "all", label: "All" }]} />}>
      <Inset flush>
        <div class="sb-table-wrap">
          <table class="sb-table">
            <Show when={estimates().length} fallback={<caption>No confirmed windows yet</caption>}>
              <thead><tr><th>Completed</th><th>Product</th><th>Limit</th><th class="num">API equivalent</th><th class="num">Measured</th></tr></thead>
              <tbody><For each={estimates().slice(0, shown())}>{(row: any) =>
                <tr>
                  <td>{shortDate(row.completed_at)}</td>
                  <td><span class="sb-keyed"><Swatch colour={colours().get(row.product)} />{row.product}</span></td>
                  <td>{windowLabel(row.window)}<Show when={promotionOf(row)}>{(hit) => <span class="muted" title={hit().whole ? "All of this window was in the promotion" : "Part of this window was in the promotion"}> · {hit().promotion.name.toLowerCase()}, {hit().promotion.factor}×</span>}</Show></td>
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

  </Site>;
}

type MixProvider = "claude" | "codex";
type MixWindow = "weekly" | "five_hour";
type MixSpan = "8" | "12" | "26";

// Model mix over time for one subscription: 100% stacked bars per window, colour-keyed by model.
function MixOverTime(props: { models: any[]; labelOf: (model: string) => string }) {
  const initial: MixProvider = props.models.some((row: any) => row.provider === "claude") ? "claude" : "codex";
  const [provider, setProvider] = createSignal<MixProvider>(initial);
  const [window, setWindow] = createSignal<MixWindow>("weekly");
  const [span, setSpan] = createSignal<MixSpan>("12");

  const clean = createMemo(() => (props.models || []).filter((row: any) =>
    row.resets_at && Number.isFinite(Date.parse(row.resets_at)) && Date.parse(row.resets_at) <= Date.now()
    && Number(row.total_tokens) > 0 && (row.provider === "claude" || row.provider === "codex")));
  const providerRows = createMemo(() => clean().filter((row: any) => row.provider === provider()));
  // Everyone's mix is per week only, and in percent.
  const machines = createMemo(() => Math.max(0, ...providerRows().map((row: any) => row.machines ?? 0)));
  createEffect(() => { if (machines()) setWindow("weekly"); });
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
  // Parts that touch must be told apart, so this chart takes the categorical colours and not shades of one.
  const colourFor = (name: string) => token(name === "Other" ? "--series-other" : `--series-${modelNames().indexOf(name) + 1}`);
  const categories = createMemo(() => {
    const present = new Set<string>();
    for (const row of mix()) for (const part of row.parts) present.add(categoryOf(part.model));
    return [...modelNames().filter((name) => present.has(name)), ...(present.has("Other") ? ["Other"] : [])];
  });

  const optionMix = () => {
    const rows = mix();
    const cats = categories();
    const p = palette();
    const tilted = window() === "five_hour" || rows.length > 16;
    const tokensFor = (row: any, name: string) => row.parts.reduce((sum: number, part: any) =>
      sum + (categoryOf(part.model) === name ? Number(part.tokens || 0) : 0), 0);
    const series = cats.map((name) => ({
      name, type: "bar", stack: "mix", barMaxWidth: 38,
      data: rows.map((row: any) => row.total > 0 ? +(100 * tokensFor(row, name) / row.total).toFixed(2) : 0),
      itemStyle: { color: colourFor(name), borderRadius: name === cats[cats.length - 1] ? [3, 3, 0, 0] : 0 },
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

  const title = () => `Which models ${provider() === "claude" ? "Claude Code" : "Codex"} used`;
  const note = () => `${machines() ? `Average share of tokens per week across ${plural(machines(), "account")}.` : `Share of tokens in each ${window() === "weekly" ? "week" : "5-hour window"}.`}`
    + (used().length ? ` Most used: ${props.labelOf(used()[0].model)}, ${Math.round(used()[0].share * 100)}%.` : "");
  const legend = () => categories().map((name) => ({ label: name === "Other" ? "Other" : props.labelOf(name), colour: colourFor(name) }));
  const source = "Measured by SubBench";

  return <section class="sb-section" aria-label="Model mix over time">
    <Tools label="Model mix" end={<ShareMenu shared={() => ({ title: title(), note: note(), source, legend: legend(), option: optionMix })} />}>
      <Segmented label="Subscription" size="sm" value={provider()} onChange={(v) => setProvider(v)}
        options={[{ value: "claude", label: "Claude Code" }, { value: "codex", label: "Codex" }]} />
      <Show when={!machines()}><Segmented label="Limit" size="sm" value={window()} onChange={(v) => setWindow(v)}
        options={[{ value: "weekly", label: "Weekly" }, { value: "five_hour", label: "5-hour" }]} /></Show>
      <Segmented label="How many windows" size="sm" value={span()} onChange={(v) => setSpan(v)}
        options={(["8", "12", "26"] as const).map((n) => ({ value: n, label: `Last ${n}` }))} />
    </Tools>
    <Figure title={title()} note={note()} source={source} legend={<Legend items={legend().map((item) => ({ ...item, kind: "dot" as const }))} />}>
      <div class="sb-figure-chart short">
        <Show when={mix().length} fallback={<div class="sb-chart-empty">No model mix data for this subscription yet.</div>}>
          <EChart option={optionMix} label={title()} />
        </Show>
      </div>
    </Figure>
  </section>;
}

mount(() => <Subscriptions />);
