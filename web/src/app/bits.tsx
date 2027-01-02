import { For, Show, type JSX } from "solid-js";

/* Site pieces that Conduit's app library does not draw. They take their sizes, face and tones from the design tokens
 * (docs/design.md). */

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

export type LegendItem = { label: string; colour?: string; kind?: "line" | "dot" | "dash" | "dotted" | "ring" };
export function Legend(props: { items: LegendItem[] }) {
  return <div class="sb-legend"><For each={props.items}>{(item) =>
    <span><i data-dot={item.kind === "dot" ? "" : undefined} data-dash={item.kind === "dash" ? "" : item.kind === "dotted" ? "dot" : undefined} data-ring={item.kind === "ring" ? "" : undefined}
      style={{ background: item.kind === "dash" || item.kind === "dotted" || item.kind === "ring" ? undefined : item.colour, "border-color": item.colour }} />{item.label}</span>}</For></div>;
}

export const Skeleton = (props: { height?: string }) => <div class="sb-skeleton" style={{ height: props.height ?? "12rem" }} />;

export const link = (href: string) => () => location.assign(href);
