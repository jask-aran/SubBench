import { createSignal, For, Show, type JSX } from "solid-js";
import { CheckIcon, CopyIcon, DownloadIcon, LinkIcon, ShareIcon, TriangleAlertIcon } from "lucide-solid";
import { Popover, PopoverTrigger, PopoverContent } from "../conduit/menus";
import { Section, Item } from "../conduit/ui/popover";
import { renderChart, type Size } from "./echart";
import { fontOf, token } from "./tokens";
import { MARKS, type LegendItem } from "./bits";
import { healthState } from "./data";

/*
 * A figure: a chart as a card that stands on its own. It holds only what a reader of a screenshot needs (the title, how
 * to read it, the chart, where it is from). The controls that change it are in the Tools row above, outside the card.
 */

const SITE = "subbench.jask-aran.com";
export const today = () => new Date().toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

/** Demo figures say so in the card and in the picture, so neither can pass for a measurement. */
const sourced = (source: string) => healthState().state === "demo" ? `Demo data, not measured. ${source}` : source;

/** The controls of a figure: what it shows at the left, what to do with it at the right. */
export const Tools = (props: { label: string; end?: JSX.Element; children: JSX.Element }) =>
  <div class="sb-tools" role="group" aria-label={props.label}>{props.children}<div class="sb-tools-end">{props.end}</div></div>;

export function Figure(props: { title: string; note?: JSX.Element; actions?: JSX.Element; legend?: JSX.Element; source: string; label?: string; ref?: HTMLElement | ((el: HTMLElement) => void); children: JSX.Element }) {
  return <figure class="sb-figure" ref={props.ref as (el: HTMLElement) => void} aria-label={props.label ?? props.title}>
    <figcaption class="sb-figure-head"><div class="sb-figure-title"><h2>{props.title}</h2><Show when={props.note}><p>{props.note}</p></Show></div>{props.actions}</figcaption>
    {props.children}
    <Show when={props.legend}>{props.legend}</Show>
    <div class="sb-figure-source"><span><b>{SITE}</b> · {today()}</span><span>{sourced(props.source)}</span></div>
  </figure>;
}

export type Shared = {
  title: string; note?: string; source: string;
  option?: (size: Size) => any;
  /** Used in place of the option, for a chart that must be taken from the page. */
  picture?: (size: Size, scale: number) => Promise<HTMLCanvasElement>;
  legend?: LegendItem[];
};

const WIDTH = 1000, HEIGHT = 640, SCALE = 2.4, PAD = 32;

function wrap(pen: CanvasRenderingContext2D, text: string, width: number): string[] {
  const lines = [""];
  for (const word of text.split(" ")) {
    const next = lines.at(-1) ? `${lines.at(-1)} ${word}` : word;
    if (pen.measureText(next).width > width && lines.at(-1)) lines.push(word); else lines[lines.length - 1] = next;
  }
  return lines;
}

/** The figure as a picture: always 2400 x 1536, whatever the size of the reader's window. */
async function picture(shared: Shared): Promise<Blob> {
  const sans = fontOf("--font-sans");
  const title = `600 semi-expanded 28px ${sans}`, body = `400 16px ${sans}`, strong = `600 14px ${sans}`, small = `400 14px ${sans}`, mark = `400 18px ${fontOf("--font-wordmark")}`;
  await Promise.all([title, body, strong, mark].map((font) => document.fonts.load(font).catch(() => {})));
  const canvas = Object.assign(document.createElement("canvas"), { width: WIDTH * SCALE, height: HEIGHT * SCALE });
  const pen = canvas.getContext("2d")!;
  pen.scale(SCALE, SCALE);
  pen.fillStyle = token("--card");
  pen.fillRect(0, 0, WIDTH, HEIGHT);
  const write = (text: string, x: number, y: number, font: string, colour: string, align: CanvasTextAlign = "left") => {
    pen.font = font; pen.fillStyle = token(colour); pen.textAlign = align; pen.fillText(text, x, y);
    return pen.measureText(text).width;
  };
  let y = PAD + 24;
  pen.font = title;
  for (const line of wrap(pen, shared.title, WIDTH - 2 * PAD)) { write(line, PAD, y, title, "--foreground"); y += 34; }
  pen.font = body;
  y -= 6;
  if (shared.note) for (const line of wrap(pen, shared.note, WIDTH - 2 * PAD)) { write(line, PAD, y, body, "--chart-text"); y += 22; }
  let x = PAD;
  if (shared.legend?.length) {
    y += 6;
    for (const item of shared.legend) {
      pen.font = small;
      const width = 16 + pen.measureText(item.label).width;
      if (x > PAD && x + width > WIDTH - PAD) { x = PAD; y += 22; }
      const colour = token(item.colour ?? "--chart-text");
      pen.save();
      pen.translate(x, y - 11);
      if (item.kind === "dotted" || item.kind === "line") {
        pen.strokeStyle = colour; pen.lineWidth = item.kind === "line" ? 3 : 2; pen.setLineDash(item.kind === "line" ? [] : [2, 3]);
        pen.beginPath(); pen.moveTo(0, 6); pen.lineTo(12, 6); pen.stroke();
      } else {
        const mark = new Path2D(MARKS[item.shape ?? "circle"]);
        pen.fillStyle = colour; pen.fill(mark);
        if (item.shape) { pen.strokeStyle = token("--foreground"); pen.lineWidth = 1.3; pen.stroke(mark); }
      }
      pen.restore();
      write(item.label, x + 18, y, small, "--chart-text");
      x += width + 22;
    }
    y += 12;
  }
  const foot = HEIGHT - PAD;
  const size = { width: WIDTH - 2 * PAD, height: Math.round(foot - 30 - y) };
  const chart = shared.picture ? await shared.picture(size, SCALE) : await renderChart(shared.option!, size, SCALE);
  pen.drawImage(chart, PAD, y, size.width, size.height);
  const name = write("SubBench", PAD, foot, mark, "--foreground");
  write(`${SITE} · ${today()}`, PAD + name + 14, foot, small, "--chart-text");
  write(sourced(shared.source), WIDTH - PAD, foot, small, "--chart-text", "right");
  return new Promise((done, fail) => canvas.toBlob((blob) => blob ? done(blob) : fail(new Error("the picture could not be drawn")), "image/png"));
}

/** One button for every way to pass a figure on. The button itself says what happened. */
export function ShareMenu(props: { shared: () => Shared }) {
  const [open, setOpen] = createSignal(false);
  const [said, setSaid] = createSignal<{ text: string; failed?: boolean } | null>(null);
  let timer: ReturnType<typeof setTimeout>;
  const run = async (work: () => Promise<unknown>, done: string, failed: string) => {
    setOpen(false);
    clearTimeout(timer);
    try { await work(); setSaid({ text: done }); } catch { setSaid({ text: failed, failed: true }); }
    timer = setTimeout(() => setSaid(null), 2400);
  };
  const save = async () => {
    const shared = props.shared();
    const href = URL.createObjectURL(await picture(shared));
    Object.assign(document.createElement("a"), { href, download: `subbench-${shared.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}.png` }).click();
    setTimeout(() => URL.revokeObjectURL(href), 10000);
  };
  const rows = [
    // The promise goes into the clipboard item, because Safari refuses a write that starts after the click is over.
    { icon: <CopyIcon />, label: "Copy image", work: () => run(async () => navigator.clipboard.write([new ClipboardItem({ "image/png": picture(props.shared()) })]), "Image copied", "Could not copy") },
    { icon: <DownloadIcon />, label: "Download image", work: () => run(save, "Image saved", "Could not save") },
    { icon: <LinkIcon />, label: "Copy link", work: () => run(async () => navigator.clipboard.writeText(location.href), "Link copied", "Could not copy") },
  ];
  return <Popover open={open()} onOpenChange={setOpen} placement="bottom-end">
    <PopoverTrigger class="sb-pick" aria-live="polite">
      <Show when={said()} fallback={<ShareIcon />}>{said()!.failed ? <TriangleAlertIcon /> : <CheckIcon />}</Show><span>{said()?.text ?? "Share"}</span>
    </PopoverTrigger>
    <PopoverContent aria-label="Share" width="md">
      <Section><For each={rows}>{(row) => <Item icon={row.icon} onClick={row.work}>{row.label}</Item>}</For></Section>
    </PopoverContent>
  </Popover>;
}
