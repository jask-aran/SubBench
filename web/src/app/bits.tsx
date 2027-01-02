import { For, Show, type JSX } from "solid-js";

/* Site pieces that Conduit's app library does not draw. They take their sizes, face and tones from the design tokens. */

export function Section(props: { title: string; note?: JSX.Element; tools?: JSX.Element; id?: string; children: JSX.Element }) {
  return <section class="sb-section" id={props.id} aria-label={props.title}>
    <div class="sb-section-head">
      <div><h2>{props.title}</h2><Show when={props.note}><p>{props.note}</p></Show></div>
      <Show when={props.tools}><div class="sb-section-tools">{props.tools}</div></Show>
    </div>
    {props.children}
  </section>;
}

export const Inset = (props: { flush?: boolean; children?: JSX.Element }) => <div class="sb-inset" classList={{ flush: !!props.flush }}>{props.children}</div>;

export type LegendItem = { label: string; colour?: string; kind?: "line" | "dot" | "dash" | "dotted" | "ring"; /** A model's shape, in place of a dot. */ shape?: string };
/** The shapes of a model's mark, in a 12 x 12 box. */
export const MARKS: Record<string, string> = { circle: "M6 1a5 5 0 1 0 0 10a5 5 0 1 0 0-10Z", diamond: "M6 0L12 6L6 12L0 6Z", rect: "M1 1H11V11H1Z", triangle: "M6 .8L11.8 11H.2Z" };
export function LegendKey(props: { item: LegendItem }) {
  const item = () => props.item;
  return <Show when={item().shape} fallback={<span><i data-dot={item().kind === "dot" ? "" : undefined} data-dash={item().kind === "dash" ? "" : item().kind === "dotted" ? "dot" : undefined} data-ring={item().kind === "ring" ? "" : undefined}
      style={{ background: item().kind === "dash" || item().kind === "dotted" || item().kind === "ring" ? undefined : item().colour, "border-color": item().colour }} />{item().label}</span>}>
    <span><svg class="sb-mark-key" viewBox="-1 -1 14 14" aria-hidden="true"><path d={MARKS[item().shape!]} fill={item().colour} /></svg>{item().label}</span></Show>;
}
export const Legend = (props: { items: LegendItem[] }) => <div class="sb-legend"><For each={props.items}>{(item) => <LegendKey item={item} />}</For></div>;

export const Skeleton = (props: { height?: string }) => <div class="sb-skeleton" style={{ height: props.height ?? "12rem" }} />;

export const link = (href: string) => () => location.assign(href);
