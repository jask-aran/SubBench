import { names3D, type Edge3D, type Name3D } from "./names3d";
import { boxGestures, flatGestures, FULL, isFull, type View } from "./gestures";
import { createEffect, createSignal, on, onCleanup, onMount, Show, untrack } from "solid-js";

/*
 * One ECharts instance for a chart that switches between 2D and 3D. ECharts draws the 2D views on canvas and, with
 * echarts-gl, the 3D views in WebGL on the same element, so switching is a setOption on the same instance: no
 * library swap, no reload. Both are loaded on first use and kept.
 */

let enginePromise: Promise<any> | undefined;
export function engine() {
  // The font too: a canvas that is drawn before its font has loaded keeps the fallback font.
  return (enginePromise ??= Promise.all([import("echarts"), import("echarts-gl"),
    ...[400, 600, 700].map((weight) => document.fonts.load(`${weight} 14px "Archivo Variable"`, "Aa0 ←↑→↓·×≤≥").catch(() => {}))]).then(([echarts]) => echarts));
}

/** A chart drawn off the page at a fixed size, so a shared image does not depend on the reader's window. */
export async function renderChart(option: (size: Size) => any, size: Size, scale: number): Promise<HTMLCanvasElement> {
  const echarts = await engine();
  const host = document.createElement("div");
  host.style.cssText = `position:fixed;left:-10000px;top:0;width:${size.width}px;height:${size.height}px`;
  document.body.append(host);
  const chart = echarts.init(host, null, { renderer: "canvas", devicePixelRatio: scale });
  try {
    chart.setOption({ ...withoutNames(option(size)), animation: false });
    return await copyOf(chart, size, scale);
  } finally {
    chart.dispose();
    host.remove();
  }
}

async function copyOf(chart: any, size: Size, scale: number): Promise<HTMLCanvasElement> {
  await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  const image = new Image();
  // At most the chart's own ratio: above it, ECharts redraws the 2D parts only and leaves a WebGL scene out.
  image.src = chart.getDataURL({ type: "png", pixelRatio: Math.min(scale, chart.getDevicePixelRatio()) });
  await image.decode();
  const canvas = Object.assign(document.createElement("canvas"), { width: size.width * scale, height: size.height * scale });
  // Fitted, not stretched: a 3D chart comes from the page at the page's shape.
  const fit = Math.min(canvas.width / image.width, canvas.height / image.height);
  canvas.getContext("2d")!.drawImage(image, (canvas.width - image.width * fit) / 2, (canvas.height - image.height * fit) / 2, image.width * fit, image.height * fit);
  return canvas;
}

// An option may hold `names` and `edges`, for a 3D chart. ECharts does not know them, so they are taken out before it sees the option.
const withoutNames = ({ names: _names, edges: _edges, ...option }: any) => option;

export type Size = { width: number; height: number };

/** What a page can do to a chart after drawing it. */
export type ChartApi = {
  snap: (view: { alpha: number; beta: number }) => void;
  /** Bring one named series forward and fade the rest; null restores them all. */
  focus: (series: string | null) => void;
  /** The chart as it stands on the page, for a 3D view the reader has turned. */
  picture: (size: Size, scale: number) => Promise<HTMLCanvasElement>;
};

export function EChart(props: {
  option: (size: Size, view: View) => any;
  /** The axes of a flat chart that zoom. */
  zoom?: "xy" | "x";
  /** What is plotted. When it changes, the whole chart is in view again. */
  plotted?: string;
  onClick?: (params: any) => void;
  api?: (api: ChartApi) => void;
  class?: string;
  label?: string;
}) {
  let element!: HTMLDivElement;
  let chart: any;
  let names: Name3D[] = [], edges: Edge3D[] = [], stale = false, labels: ReturnType<typeof names3D>;
  let flat: ReturnType<typeof flatGestures> | undefined, box: ReturnType<typeof boxGestures> | undefined;
  const [size, setSize] = createSignal<Size>({ width: 0, height: 0 });
  const [ready, setReady] = createSignal(false);
  const [view, setView] = createSignal<View>(FULL);
  // A chart has the gestures of what it shows now.
  const [kind, setKind] = createSignal<"flat" | "box" | null>(null);
  createEffect(on(() => props.plotted, () => setView(FULL), { defer: true }));

  onMount(async () => {
    const echarts = await engine();
    if (!element) return;
    chart = echarts.init(element, null, { renderer: "canvas" });
    (element as any).__chart = chart;
    chart.on("click", (params: any) => props.onClick?.(params));
    labels = names3D(chart, echarts);
    chart.on("rendered", () => { if (stale) { stale = false; labels.place(names, edges); } });
    chart.on("grid3dcamerachanged", () => labels.place(names, edges));
    const observer = new ResizeObserver(() => {
      setSize({ width: element.clientWidth, height: element.clientHeight });
      chart?.resize();
    });
    observer.observe(element);
    setSize({ width: element.clientWidth, height: element.clientHeight });
    setReady(true);
    props.api?.({
      snap: (to) => box?.snap(to),
      focus: (series) => {
        chart?.dispatchAction({ type: "downplay" });
        if (series) chart?.dispatchAction({ type: "highlight", seriesName: series });
      },
      picture: (size, scale) => copyOf(chart, size, scale),
    });
    onCleanup(() => observer.disconnect());
  });

  const use = (next: "flat" | "box" | null) => {
    if (next === kind()) return;
    flat?.stop(); box?.stop();
    flat = next === "flat" ? flatGestures(chart, element, { along: () => props.zoom ?? null, view, setView, pick: (data) => props.onClick?.({ data }) }) : undefined;
    box = next === "box" ? boxGestures(chart, element) : undefined;
    setKind(next);
  };

  let drawn: View = FULL;
  createEffect(() => {
    if (!ready()) return;
    const s = size(), v = view();
    if (!s.width || !s.height) return;
    // notMerge: a 2D option and a 3D option share nothing, so each replaces the last outright.
    const next = props.option(s, v);
    const points = !next?.grid3D && next?.series?.some((one: any) => one.data?.some((data: any) => data?.hover));
    untrack(() => use(next?.grid3D ? "box" : points ? "flat" : null));
    if (next?.grid3D) box?.keep(next);
    if (points) {
      // gestures.ts points at the marks, so ECharts does not.
      for (const one of next.series) one.silent = true;
      next.tooltip = { ...next.tooltip, triggerOn: "none" };
    }
    if (v !== drawn) next.animation = false;
    drawn = v;
    names = next?.names ?? [];
    edges = next?.edges ?? [];
    stale = true;
    chart.setOption(withoutNames(next), { notMerge: true, lazyUpdate: true });
    flat?.redrawn();
  });

  onCleanup(() => { flat?.stop(); box?.stop(); chart?.dispose(); });
  return <>
    <div ref={element} class={props.class ?? "sb-chart"} data-zoom={kind() === "box" ? "box" : props.zoom && !isFull(view()) ? "in" : undefined} role="img" aria-label={props.label} />
    <Show when={props.zoom && kind() === "flat" && !isFull(view())}>
      <div class="sb-camera"><button type="button" onClick={() => flat?.reset()}>Reset zoom</button></div>
    </Show>
  </>;
}
