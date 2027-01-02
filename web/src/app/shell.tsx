import { createSignal, For, onMount, Show, type JSX } from "solid-js";
import { render } from "solid-js/web";
import { WalletIcon, ChartScatterIcon, MenuIcon, XIcon, PanelLeftCloseIcon, PanelLeftOpenIcon, CopyIcon, CheckIcon } from "lucide-solid";
import { NavPane, NavBrand, NavGroup, NavRow, NavRail, NavRailSection, RailButton } from "../conduit/ui/nav";
import { Button } from "../conduit/ui/controls";
import { Header, HeaderButton, HeaderNote } from "../conduit/ui/header";
import { health, healthState, refreshHealth, poll } from "./data";
// @ts-ignore
import { ago } from "../lib/format.js";
import "./styles";

export type PageKey = "subscriptions" | "models" | "notfound";

const PAGES: Array<{ key: PageKey; href: string; label: string; icon: () => JSX.Element }> = [
  { key: "subscriptions", href: "/", label: "Subscriptions", icon: () => <WalletIcon /> },
  { key: "models", href: "/models/", label: "Models", icon: () => <ChartScatterIcon /> },
];

const REPO = "https://github.com/jask-aran/SubBench";
const INSTALL = `curl -fsSL ${REPO}/releases/latest/download/install.sh | sh`;

/** GitHub's mark. Lucide has no brand icons. */
const GitHubIcon = () => <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" /></svg>;

/** Asks a visitor to add their own plan to the figures: the install command, and what it shares. */
function Invite() {
  const [state, setState] = createSignal<"" | "copied" | "failed">("");
  const copy = async () => {
    try { await navigator.clipboard.writeText(INSTALL); setState("copied"); } catch { setState("failed"); }
    setTimeout(() => setState(""), 2000);
  };
  return <section class="sb-invite" aria-label="Add your plan">
    <h2>Add your plan</h2>
    <p>Measure your Claude or ChatGPT plan on Linux, macOS or WSL. Shares weekly totals, never prompts or code.</p>
    <Button size="sm" variant="secondary" title={INSTALL} onClick={copy}>
      {state() === "copied" ? <CheckIcon /> : <CopyIcon />}<span role="status">{state() === "copied" ? "Paste in a terminal" : state() === "failed" ? "Could not copy" : "Copy install command"}</span>
    </Button>
    <p>Or show your agent this repo and ask it to help you set it up:</p>
    <a href={REPO}><GitHubIcon />jask-aran/SubBench</a>
  </section>;
}

const go = (href: string) => (event: MouseEvent) => {
  if (event.metaKey || event.ctrlKey || event.button === 1) window.open(href, "_blank");
  else location.assign(href);
};

/** The frame every page shares: Conduit's sidebar on the frame, the page in an inset pane with its header. */
export function Site(props: { page: PageKey; actions?: JSX.Element; fill?: boolean; children: JSX.Element }) {
  const [drawer, setDrawer] = createSignal<"open" | "shut">("shut");
  // Narrow, the sidebar is Conduit's phone drawer over the page; wide, it sits on the frame.
  const narrowQuery = matchMedia("(max-width: 760px)");
  const [narrow, setNarrow] = createSignal(narrowQuery.matches);
  narrowQuery.addEventListener("change", () => { setNarrow(narrowQuery.matches); setDrawer("shut"); });
  // Folded to its rail on a desktop, remembered across pages.
  const [folded, setFolded] = createSignal((() => { try { return localStorage.getItem("sb-nav") === "folded"; } catch { return false; } })());
  const fold = (next: boolean) => { setFolded(next); try { localStorage.setItem("sb-nav", next ? "folded" : "open"); } catch { /* not remembered */ } };
  onMount(() => poll(refreshHealth));
  const status = () => healthState();
  return <div class="sb-frame" data-drawer={drawer()}>
    <NavPane drawer={narrow() ? drawer() : undefined} collapsed={!narrow() && folded()} folded={!narrow() && folded()}
      head={<><NavBrand name="SubBench" onClick={go("/")} />
      <Show when={narrow()} fallback={<HeaderButton class="sb-nav-toggle" label={folded() ? "Expand sidebar" : "Collapse sidebar"}
        icon={folded() ? <PanelLeftOpenIcon /> : <PanelLeftCloseIcon />} onClick={() => fold(!folded())} />}>
        <HeaderButton label="Close menu" icon={<XIcon />} onClick={() => setDrawer("shut")} /></Show></>}
      foot={<>
        <Invite />
        <div class="sb-nav-status" data-state={status().state}>
          <span class="sb-dot" />
          <span>{status().state === "live" ? `Updated ${ago(health()?.last_report_at)}` : status().label}</span>
        </div>
      </>}>
      <NavRail label="Pages">
        <NavRailSection>
          <For each={PAGES}>{(page) => <RailButton aria-label={page.label} title={page.label} current={page.key === props.page} onClick={go(page.href)}>{page.icon()}</RailButton>}</For>
          <RailButton aria-label="GitHub" title="GitHub" onClick={go(REPO)}><GitHubIcon /></RailButton>
        </NavRailSection>
      </NavRail>
      <NavGroup label="Pages">
        <For each={PAGES}>{(page) =>
          <NavRow icon={page.icon()} current={page.key === props.page} onClick={go(page.href)}>{page.label}</NavRow>}</For>
        <NavRow icon={<GitHubIcon />} onClick={go(REPO)}>GitHub</NavRow>
      </NavGroup>
      <NavGroup label="Sources">
        <NavRow onClick={go("https://artificialanalysis.ai")}>Artificial Analysis</NavRow>
        <NavRow onClick={go("https://deepswe.datacurve.ai")}>DeepSWE</NavRow>
        <NavRow onClick={go("https://cognition.com/frontiercode")}>FrontierCode</NavRow>
        <NavRow onClick={go("https://grok.com/evals")}>CodeBench</NavRow>
      </NavGroup>
    </NavPane>
    <div class="sb-scrim" onClick={() => setDrawer("shut")} />
    <main class="sb-pane" id="main">
      <Header after={<Show when={status().state === "demo"}><HeaderNote label="Demo data" /></Show>}
        actions={<>{props.actions}<HeaderButton class="sb-menu-button" label="Menu" icon={<MenuIcon />} onClick={() => setDrawer(drawer() === "open" ? "shut" : "open")} /></>}>
        <a class="sb-mark" href="/">SubBench</a>
      </Header>
      <div class="sb-scroll">
        <div class="sb-content" classList={{ fill: !!props.fill }}>
          {props.children}
          <Foot />
        </div>
      </div>
    </main>
  </div>;
}

function Foot() {
  const status = () => healthState();
  const h = () => health();
  return <footer class="sb-foot" data-stale={status().state === "stale" || status().state === "down" ? "" : undefined}>
    <span>
      <Show when={h()} fallback={"Subscription data offline"}>
        {(status().state === "stale" ? "Stale · " : "") + (h()?.demo ? "Demo data · " : "")
          + `Updated ${ago(h()?.last_report_at)} · ${Number(h()?.entitlement_rows ?? 0).toLocaleString()} readings`}
      </Show>
    </span>
    <span>Benchmarks: Artificial Analysis, DeepSWE, FrontierCode, CodeBench</span>
  </footer>;
}

export function mount(component: () => JSX.Element) {
  document.documentElement.classList.add("dark");
  render(component, document.getElementById("app")!);
}
