import { createEffect, createMemo, createResource, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { Site, mount } from "../app/shell";
import { Section, Inset, Legend, Skeleton } from "../app/bits";
import { Plot, basic } from "../app/plot";
import { EChart, type ChartApi, type Size } from "../app/echart";
import { optionPlans } from "../app/modelchart";
import { Picker, type PickGroup } from "../app/picker";
import { valueLines, hoverHTML } from "../app/charts";
import { loadFrontier, loadReports, personal, productColors, poll, PROVIDER_NAME, type Reports } from "../app/data";
import { measuredPlans, planSeries } from "../app/plans";
import { Segmented, Swatch } from "../conduit/ui/controls";
import { DashMore } from "../conduit/ui/dashboard";
import { ExternalLinkIcon } from "lucide-solid";
import { alpha, fontOf, token } from "../app/tokens";
import { vibrantColor } from "../app/annotations";
// @ts-ignore
import { familyVibrancy } from "../lib/labels.js";
// @ts-ignore
import { money, range, plural, shortDate, dayMonth, integer, escapeHTML } from "../lib/format.js";
// @ts-ignore
import { summaryCards, visibleEstimates, trendPoints, modelTotals, mixByWindow, windowLabel } from "../lib/value.js";
// @ts-ignore
import { points as metricPoints, matchModel, familyColor } from "../lib/frontier.js";

/*
 * Subscriptions, the home page: what each plan is worth. A compact plan strip puts each plan's typical weekly value,
 * value multiple and 5-hour value at a glance. Below, the large chart composes views from the Models page and sees
 * them through the plans: tasks a week, tasks per dollar, and value over time. Pointing at a plan anywhere brings
 * its line forward. Model mix over time and the confirmed-window table sit below the chart; collector checks live
 * outside this page.
 */

type View = "week" | "dollar" | "value";
const VIEWS: Array<{ id: View; title: string; read: string }> = [
  { id: "week", title: "Tasks a week", read: "Typical tasks one weekly limit pays for, at public API prices, against the score. Each line joins a plan's best trade-offs: up is a better model, right is more tasks." },
  { id: "dollar", title: "Tasks per dollar", read: "Typical (median) tasks per week over the week's share of the plan's price across recent completed weeks, so a temporary promotion does not skew the comparison." },
  { id: "value", title: "Value over time", read: "The API-equivalent value of one full limit, week by week, pooled across accounts." },
];
const params = new URLSearchParams(location.search);

const fiveHourText = (limit: any) => {
  if (!limit) return "—";
  if (limit.state === "settled") return money(limit.row.estimate_usd);
  if (limit.state === "range") return range(limit.row);
  return "—";
};
const counted = (row: any) => row.machines ? plural(row.machines, "machine") : `${plural(row.window_count, "window")} · ${plural(row.account_count, "account")}`;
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
          plan, fiveHour, live: weekly?.live ?? null,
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
  const planOption = (size: Size) => optionPlans({
    plans: series(), size, labels: names() && size.width > 640, perDollar: view() === "dollar",
    labelPlan: focus(),
    score: { title: metric()?.label ?? "Score", log: false, percent: metric()?.format === "percent", higherBetter: true },
  });

  const lines = (window: string) => createMemo(() => {
    const h = history();
    if (!h) return null;
    const pts = trendPoints(h.product_series).filter((row: any) => row.window === window);
    if (!pts.length) return null;
    const names = [...new Set(pts.map((row: any) => row.product))] as string[];
    const chart = valueLines(names.map((name) => ({
      name, colour: colours().get(name) ?? "var(--series-1)",
      points: pts.filter((row: any) => row.product === name).map((row: any) => ({ x: row.completed_ms, y: row.estimate_usd,
        tip: hoverHTML(name, [["Period", shortDate(row.completed_at)], ["Value", money(row.estimate_usd)], ["Pooled", counted(row)]]) })),
      open: null,
    })), { height: 260 });
    return { chart, names };
  });
  const weekly = lines("weekly");
  const five = lines("five_hour");
  const activeTrend = () => (trendWindow() === "weekly" ? weekly() : five());
  const modelsHref = () => `/models/?view=plans${view() === "dollar" ? "&basis=dollar" : ""}&lens=${encodeURIComponent(lens())}`;

  // The person's most-used model over recent windows, named by the benchmark bundle when it can be.
  const topModel = createMemo(() => {
    const top = modelTotals(reports()?.models?.models || [], { windows: 6 })[0];
    if (!top) return null;
    const entity = index() ? matchModel(top.model, index()!.entities.model) : null;
    return { name: entity?.label ?? top.model, share: top.share, matched: !!entity };
  });

  const [limitFilter, setLimitFilter] = createSignal<"weekly" | "five_hour" | "all">("weekly");
  const [shown, setShown] = createSignal(20);
  const estimates = createMemo(() => visibleEstimates(history()?.windows || []).slice().reverse()
    .filter((row: any) => limitFilter() === "all" || row.window === limitFilter()));
  const point = (name: string) => ({ onMouseEnter: () => setFocus(name), onMouseLeave: () => setFocus(null), onFocusIn: () => setFocus(name), onFocusOut: () => setFocus(null) });

  // The chart fills whatever viewport remains below the plan strip and stops above the fold.
  let chartHost!: HTMLDivElement;
  const [chartHeight, setChartHeight] = createSignal<number | null>(null);
  const fitChart = () => {
    if (!chartHost) return;
    const scroller = chartHost.closest(".sb-scroll") as HTMLElement | null;
    const top = chartHost.getBoundingClientRect().top + (scroller?.scrollTop ?? 0) - (scroller?.getBoundingClientRect().top ?? 0);
    const scrollerTop = scroller?.getBoundingClientRect().top ?? 0;
    setChartHeight(Math.max(320, Math.round(window.innerHeight - scrollerTop - top - 16)));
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

  return <Site page="subscriptions" title="Subscriptions" wide>

    <section class="sb-plan-strip" aria-label="Plans">
      <Show when={!reports.loading} fallback={<Skeleton height="7rem" />}>
        <Show when={planSummaries().length} fallback={<div class="sb-plan-strip-empty">{reports()?.error ? `Subscription data unavailable: ${reports()!.error}` : "Nothing measured yet"}</div>}>
          <For each={planSummaries()}>{(item) =>
            <article class="sb-plan-summary" data-focus={focus() === item.plan.name ? "" : undefined} tabindex="0" {...point(item.plan.name)}>
              <div class="sb-plan-summary-top">
                <span class="sb-plan-summary-name"><Swatch colour={item.plan.colour} />{item.plan.name}</span>
                <span class="sb-plan-summary-price">{item.plan.monthly ? `$${item.plan.monthly}/mo` : "scoped limit"}</span>
              </div>
              <div class="sb-plan-summary-value">{money(item.plan.value)}<small>/ typical week</small></div>
              <div class="sb-plan-summary-meta">
                <Show when={item.plan.multiple} fallback={<>≈ <b>{money(item.plan.value * 52 / 12)}</b> / month</>}>
                  <span title="Typical weekly API-equivalent value divided by the weekly share of this plan's price">
                    <b>{item.plan.multiple!.toFixed(1)}×</b> its price</span>
                </Show>
                <Show when={item.plan.machines}>{(n) => <span title="The median of every machine that shares its figures"> · {n()} machines</span>}</Show>
              </div>
              <div class="sb-plan-summary-limits">
                <span class="sb-plan-summary-fact" title={fiveHourTitle(item.fiveHour)}><span class="sb-plan-fact-label">5-hour</span> <b>{fiveHourText(item.fiveHour)}</b></span>
                <Show when={item.live}>{(live: any) =>
                  <span class="sb-plan-summary-fact sb-plan-summary-live" title={`${range(live())} · ${Math.round(live().covered_quota_percent ?? 0)}% of the limit measured`}>
                    <span class="sb-plan-fact-label">this week</span> <b>{money(live().estimate_usd)}</b>
                    <small>{Math.round(live().covered_quota_percent ?? 0)}% measured</small>
                  </span>}</Show>
              </div>
              <Show when={item.scoped.length}>
                <div class="sb-plan-summary-scoped">
                  <For each={item.scoped}>{(other) =>
                    <span class="sb-plan-summary-scoped-item" title="Scoped limit included in this plan">
                      <span class="sb-plan-fact-label"><Swatch colour={other.colour} />{other.name.split(" · ").slice(1).join(" · ")} limit</span>
                      <b>{money(other.value)}</b><span class="sb-plan-scoped-unit">/ typical week</span>
                    </span>}</For>
                </div>
              </Show>
            </article>}</For>
        </Show>
      </Show>
    </section>

    <section class="sb-plan-view sb-canvas-main" aria-label="View">
      <nav class="sb-questions" aria-label="Views">
        <For each={VIEWS}>{(v) => <button type="button" class="sb-question" aria-pressed={view() === v.id} title={v.read} onClick={() => setView(v.id)}>{v.title}</button>}</For>
        <span class="grow" />
        <Show when={view() !== "value"} fallback={<Segmented label="Limit" size="sm" value={trendWindow()} onChange={setTrendWindow}
          options={[{ value: "weekly", label: "Weekly" }, { value: "five_hour", label: "5-hour" }]} />}>
          <Picker value={lens()} groups={lensGroups()} onChoose={setLens} placeholder="Find a benchmark" title="Benchmark" width="lg" />
          <button type="button" class="sb-chip" aria-pressed={names()} title="Show model names on the chart" onClick={() => setNames(!names())}>Model names</button>
          <a class="sb-chip" href={modelsHref()} title="Open this view in Models to add measures, limits and filters"><ExternalLinkIcon />Open in Models</a>
        </Show>
      </nav>
      <div class="sb-canvas-title">
        <h2 title={asked().read}>{view() === "value" ? `Value over time · ${trendWindow() === "weekly" ? "weekly limit" : "5-hour limit"}` : `${metric()?.label ?? ""} · ${asked().title.toLowerCase()}`}</h2>
      </div>
      <div class="sb-canvas-chart sb-plan-chart" ref={chartHost} style={chartHeight() ? { height: `${chartHeight()}px`, "min-height": "0" } : undefined}>
        <Show when={view() !== "value"} fallback={
          <Show when={activeTrend()} fallback={<Show when={!reports.loading} fallback={<Skeleton />}><div class="sb-chart-empty" style={{ height: "100%" }}>No confirmed windows yet</div></Show>}>
            <Plot plotly={basic} data={() => activeTrend()!.chart.traces} layout={() => ({ ...activeTrend()!.chart.layout, height: undefined, autosize: true })} label="Value over time" />
          </Show>}>
          <Show when={index() && !reports.loading} fallback={<Skeleton />}>
            <Show when={series().length} fallback={<div class="sb-chart-empty" style={{ height: "100%" }}>No plan covers a model with a cost per task on this benchmark. Pick another.</div>}>
              <EChart option={planOption} api={setApi} label="What each plan gets done" />
            </Show>
          </Show>
        </Show>
      </div>
    </section>

    <Show when={!reports.loading} fallback={<Section title="Model mix over time"><Skeleton height="18rem" /></Section>}>
      <Show when={reports()?.models?.models?.length} fallback={<Section title="Model mix over time"><Inset><div class="sb-chart-empty">No model tokens reported yet.</div></Inset></Section>}>
        <MixOverTime models={reports()!.models.models} topModel={topModel()} labelOf={(model) => {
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
                  <td class="data">{shortDate(row.completed_at)}</td>
                  <td><span style={{ display: "inline-flex", gap: "var(--space-sm)", "align-items": "center" }}><Swatch colour={colours().get(row.product)} />{row.product}</span></td>
                  <td>{windowLabel(row.window)}</td>
                  <td class="num">{money(row.estimate_usd)}</td>
                  <td class="num">{row.machines ? plural(row.machines, "machine") : Number.isFinite(row.coverage_percent) ? `${Math.round(row.coverage_percent)}% of the limit` : "—"}</td>
                </tr>}</For></tbody>
            </Show>
          </table>
        </div>
        <Show when={estimates().length > shown()}>
          <div style={{ padding: "var(--space-sm)" }}><DashMore count={estimates().length - shown()} onClick={() => setShown(shown() + 40)}>Show more</DashMore></div>
        </Show>
      </Inset>
    </Section>

  </Site>;
}

type MixProvider = "claude" | "codex";
type MixWindow = "weekly" | "five_hour";
type MixSpan = "8" | "12" | "26";

// Model mix over time for one subscription: 100% stacked bars per window, colour-keyed by model.
function MixOverTime(props: { models: any[]; topModel: { name: string; share: number; matched: boolean } | null; labelOf: (model: string) => string }) {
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
  // Stable colours for the eight largest models of the selected subscription; the rest stack as "Other".
  const modelNames = createMemo(() => {
    const totals = new Map<string, number>();
    for (const row of providerRows()) totals.set(row.model, (totals.get(row.model) || 0) + Number(row.total_tokens || 0));
    return [...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([model]) => model);
  });
  // A model hierarchy estimate for vibrancy when usage rows have no benchmark score of their own:
  // newer version numbers and higher tiers sit brighter within the subscription's family hue.
  const modelPower = (label: string) => {
    const text = String(label).toLowerCase().replace(/-20\d{6}$/, "").replace(/-(\d)-(\d)/g, "-$1.$2");
    const version = Number(/(\d+(?:\.\d+)?)/.exec(text)?.[1] ?? 0);
    const tier = /opus|fable/.test(text) ? 3 : /sonnet/.test(text) ? 2 : /haiku/.test(text) ? 1 : 2;
    return tier * 100 + version;
  };
  const family = () => provider() === "claude" ? "Anthropic" : "OpenAI";
  const colourOf = createMemo(() => {
    const base = familyColor(family());
    const v = familyVibrancy(
      modelNames().map((model) => ({ group: model, family: family(), strength: modelPower(props.labelOf(model)) })),
      { groupOf: (row: any) => row.group, familyOf: (row: any) => row.family, strengthOf: (row: any) => row.strength },
    );
    return new Map(modelNames().map((model) => [model, vibrantColor(base, v.get(model) ?? 1)]));
  });
  const categoryOf = (model: string) => modelNames().includes(model) ? model : "Other";
  const colourFor = (name: string) => name === "Other" ? token("--series-other") : colourOf().get(name) ?? token("--series-other");
  const mix = createMemo(() => mixByWindow(providerRows(), { provider: provider(), window: window(), limit: Number(span()) }));
  const categories = createMemo(() => {
    const present = new Set<string>();
    for (const row of mix()) for (const part of row.parts) present.add(categoryOf(part.model));
    return [...modelNames().filter((name) => present.has(name)), ...(present.has("Other") ? ["Other"] : [])];
  });

  const optionMix = () => {
    const rows = mix();
    const cats = categories();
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
      backgroundColor: "transparent", animationDuration: 250,
      textStyle: { fontFamily: fontOf("--font-sans") },
      grid: { left: 54, right: 14, top: 14, bottom: window() === "five_hour" ? 68 : 52 },
      tooltip: {
        trigger: "axis", axisPointer: { type: "shadow" }, confine: true, transitionDuration: 0, padding: [8, 10],
        backgroundColor: token("--popover"), borderColor: alpha(token("--foreground"), 0.16), borderWidth: 1,
        textStyle: { color: token("--foreground"), fontFamily: fontOf("--font-sans"), fontSize: 12 },
        extraCssText: "border-radius:10px;box-shadow:0 18px 40px -12px rgba(0,0,0,.55);",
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
        axisLine: { show: false }, axisTick: { show: false }, splitLine: { show: false },
        axisLabel: { color: token("--muted-foreground"), fontFamily: fontOf("--font-data"), fontSize: 11, hideOverlap: true,
          rotate: window() === "five_hour" ? 32 : rows.length > 16 ? 32 : 0 },
      },
      yAxis: {
        type: "value", min: 0, max: 100, interval: 25,
        axisLine: { show: false }, axisTick: { show: false },
        axisLabel: { color: token("--muted-foreground"), fontFamily: fontOf("--font-data"), fontSize: 11, formatter: "{value}%" },
        splitLine: { lineStyle: { color: token("--border") } },
      },
      series,
    };
  };

  return <Section title="Model mix over time"
    note={<>{props.topModel ? <>Most-used model: <b>{props.topModel.name}</b> ({Math.round(props.topModel.share * 100)}% of tokens). </> : null}{machines() ? `Average share of tokens per week across ${plural(machines(), "machine")}.` : "Share of tokens per window for one subscription."}</>}
    tools={<>
      <Segmented label="Subscription" size="sm" value={provider()} onChange={(v) => setProvider(v)}
        options={[{ value: "claude", label: "Claude Code" }, { value: "codex", label: "Codex" }]} />
      <Show when={!machines()}><Segmented label="Limit" size="sm" value={window()} onChange={(v) => setWindow(v)}
        options={[{ value: "weekly", label: "Weekly" }, { value: "five_hour", label: "5-hour" }]} /></Show>
      <span class="sb-mix-span"><span class="sb-note">Last</span>
        <Segmented label="Recent windows" size="sm" value={span()} onChange={(v) => setSpan(v)}
          options={[{ value: "8", label: "8" }, { value: "12", label: "12" }, { value: "26", label: "26" }]} />
        <span class="sb-note">windows</span></span>
    </>}>
    <Inset>
      <div class="sb-mix-chart">
        <Show when={mix().length} fallback={<div class="sb-chart-empty" style={{ height: "100%" }}>No model mix data for this subscription yet.</div>}>
          <EChart option={optionMix} label="Model mix over time" />
        </Show>
      </div>
      <Show when={categories().length}>
        <Legend items={categories().map((name) => ({ label: name === "Other" ? "Other" : props.labelOf(name), colour: colourFor(name), kind: "dot" as const }))} />
      </Show>
    </Inset>
  </Section>;
}

mount(() => <Subscriptions />);
