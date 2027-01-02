import { createSignal } from "solid-js";
// @ts-ignore -- plain JS modules shared with the Node tests
import { indexBundle, matchModel } from "../lib/frontier.js";
// @ts-ignore
import { setCatalogue } from "../lib/identity.js";
import { planColour } from "./annotations";
// @ts-ignore
import { summaryCards, headline, modelTotals, freshness, withEveryone, mixOfEveryone } from "../lib/value.js";

/*
 * Loading shared by the pages. The benchmark bundle is a static file built into the site; the subscription reports
 * come from the Worker. Each loads on its own, so the benchmark pages work when the API is unreachable and the
 * subscription pages say so rather than failing.
 */

export type Health = { demo?: boolean; last_report_at?: string; last_ingest_at?: string; entitlement_rows?: number } | null;
export type Index = ReturnType<typeof indexBundle>;

export async function loadJSON<T = any>(path: string, timeout = 15000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(path, { signal: controller.signal, headers: { accept: "application/json" } });
    if (!response.ok) throw new Error(`${path} → ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

let frontier: Promise<Index> | undefined;
export const loadFrontier = () => (frontier ??= loadJSON("/data/frontier.json", 30000).then((bundle) => { setCatalogue(bundle); return indexBundle(bundle); }));

// Everything the site serves about subscriptions comes in one answer (/api/site), which the shell and the page share.
// Requests to the Worker are what the site has least of, so a view makes one, and none within five minutes.
export type Reports = { history: any | null; models: any | null; error: string | null };
let lastGood: Reports | undefined;
let loading: { at: number; answer: Promise<any> } | undefined;
const loadSite = () => {
  if (!loading || Date.now() - loading.at > 60000) {
    const answer = loadJSON("/api/site");
    loading = { at: Date.now(), answer };
    answer.catch(() => { loading = undefined; });
  }
  return loading.answer;
};
export async function loadReports(): Promise<Reports> {
  try {
    const { owner, community } = await loadSite();
    return (lastGood = { history: withEveryone(owner, community), models: { models: mixOfEveryone(owner?.models, community) }, error: null });
  } catch (error) {
    // A refresh that fails leaves what the page already shows.
    if (lastGood) return lastGood;
    return { history: null, models: null, error: String((error as Error)?.message ?? error) };
  }
}

const [health, setHealth] = createSignal<Health>(null);
const [healthError, setHealthError] = createSignal<string | null>(null);
export { health, healthError };
export async function refreshHealth() {
  try {
    setHealth((await loadSite()).health);
    setHealthError(null);
  } catch (error) {
    setHealthError(String((error as Error).message ?? error));
  }
}
export const healthState = () => (healthError() && !health() ? { state: "down", label: "Offline" } : freshness(health()));

// A push lands every half hour. Polling faster, or while the tab is hidden, only spends requests on a page that has
// not changed.
export const REFRESH_MS = 30 * 60 * 1000;
export function poll(refresh: () => void) {
  const tick = () => { if (!document.hidden) refresh(); };
  tick();
  const timer = setInterval(tick, REFRESH_MS);
  let at = Date.now();
  document.addEventListener("visibilitychange", () => { if (!document.hidden && Date.now() - at > REFRESH_MS) { at = Date.now(); refresh(); } });
  return () => clearInterval(timer);
}

export type Mine = { entity: any; share: number; tokens: number; usageName: string; provider: string };
export type Personal = { mine: Map<string, Mine>; products: Array<{ card: any; headline: any }>; available: boolean };

/** What the person's own usage brings to the benchmark pages: which benchmarked models they actually run, and what
 *  one week of each subscription is worth at API prices. */
export function personal(index: Index, reports: Reports | null): Personal {
  const out: Personal = { mine: new Map(), products: [], available: false };
  if (!reports) return out;
  for (const row of modelTotals(reports.models?.models || [], { windows: 6 })) {
    const entity = matchModel(row.model, index.entities.model);
    if (!entity) continue;
    const prior = out.mine.get(entity.id);
    out.mine.set(entity.id, { entity, share: (prior?.share || 0) + row.share, tokens: (prior?.tokens || 0) + row.tokens, usageName: row.model, provider: row.provider });
  }
  const h = reports.history || {};
  out.products = summaryCards(h.products || [], h.windows || [], h.products_likely || [], h.products_open || [])
    .map((card: any) => ({ card, headline: headline(card) }))
    .filter((item: any) => item.headline);
  out.available = out.mine.size > 0 || out.products.length > 0;
  return out;
}

export const PROVIDER_NAME: Record<string, string> = { codex: "OpenAI", claude: "Anthropic" };

/** Each plan's colour by its name. */
export const productColors = (names: Array<{ name: string; provider: string | null }>) =>
  new Map(names.map((item) => [item.name, planColour(item.provider, item.name)]));
