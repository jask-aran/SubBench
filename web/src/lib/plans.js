// What each plan costs its subscriber: list prices in US dollars per month, as published by the provider. The
// collector measures what a plan delivers (its API-equivalent value per weekly limit); this is the other side of the
// ratio. Prices change: edit this table, with its date, when a provider changes one.
//
// Checked 2026-11-02 against the providers' pricing pages as reported by third-party pricing summaries.
// "ChatGPT Pro" is the $200 tier; a $100 Pro tier launched in April 2026 and the meter does not yet say which one an
// account holds, so a $100 subscriber's value per dollar reads half its true figure until the collector reports it.
export const PRICES_CHECKED = "2026-11-02";
export const PLAN_PRICES = {
  "claude pro": 20,
  "claude max 5x": 100,
  "claude max 20x": 200,
  "chatgpt go": 8,
  "chatgpt plus": 20,
  "chatgpt pro": 200,
};

const WEEKS_PER_MONTH = 52 / 12;

export function planPrice(name) {
  const monthly = PLAN_PRICES[String(name || "").trim().toLowerCase()];
  return Number.isFinite(monthly) ? { monthly, weekly: monthly / WEEKS_PER_MONTH } : null;
}

// How many times its price a plan's measured weekly value is: 15 means a week of use would have cost 15 times the
// week's share of the subscription at public API prices.
export function valueMultiple(name, weeklyValue) {
  const price = planPrice(name);
  return price && weeklyValue > 0 ? weeklyValue / price.weekly : null;
}

// Benchmark tasks per dollar of subscription: the tasks one weekly limit buys over the week's share of the price.
export function tasksPerDollar(name, weeklyValue, costPerTask) {
  const price = planPrice(name);
  return price && weeklyValue > 0 && costPerTask > 0 ? weeklyValue / costPerTask / price.weekly : null;
}


// Typical recent weekly value for cross-plan comparisons. A single latest window can be a
// promotion, a holiday or an unusual workload; the median of completed direct weekly
// windows from the last 35 days (up to five weeks) describes the plan more robustly. Live
// in-progress estimates are never used here: a partial week is not comparable with a
// settled one.
export const TYPICAL_PLAN_DAYS = 35;
const DAY_MS = 86400000;

export function recentCompletedWeekly(windows = [], productName, now = Date.now()) {
  const cutoff = now - TYPICAL_PLAN_DAYS * DAY_MS;
  const rows = [];
  for (const row of windows || []) {
    if (String(row.product || "") !== String(productName || "")) continue;
    const weekly = row.window === "weekly" || String(row.window || "").startsWith("weekly_");
    if (!weekly || String(row.reset_key || "").includes("~via~")) continue;
    const at = Date.parse(row.reset_key);
    const value = Number(row.estimate_usd);
    if (!Number.isFinite(at) || at > now || at < cutoff || !(value > 0)) continue;
    rows.push({ at, value, covered_quota_percent: Number(row.covered_quota_percent) || 0, tier: row.tier || null, reset_key: row.reset_key });
  }
  return rows.sort((a, b) => a.at - b.at);
}

export function typicalWeeklyValue(windows = [], productName, now = Date.now()) {
  const rows = recentCompletedWeekly(windows, productName, now);
  if (!rows.length) return null;
  // Each finished week counts for the quota it actually measured, like the server's
  // pooled product estimate: a week with 18 measured points says less than one with 80.
  const weighted = rows
    .map((row) => ({ value: row.value, weight: row.covered_quota_percent > 0 ? row.covered_quota_percent : 1 }))
    .sort((a, b) => a.value - b.value);
  const half = weighted.reduce((sum, row) => sum + row.weight, 0) / 2;
  let seen = 0;
  let value = weighted[weighted.length - 1].value;
  for (let i = 0; i < weighted.length; i++) {
    seen += weighted[i].weight;
    if (seen > half + 1e-12 || i + 1 === weighted.length) { value = weighted[i].value; break; }
    if (Math.abs(seen - half) <= 1e-12) { value = (weighted[i].value + weighted[i + 1].value) / 2; break; }
  }
  return { value, window_count: rows.length, latest_reset: rows[rows.length - 1].reset_key };
}

// The weekly value a plan contributes to cross-plan comparisons: the median of its
// completed weekly windows from the last 35 days, falling back to the card's settled
// headline when no windows list was supplied, and only then to a live in-progress figure.
export function planWeeklyValue(name, headline, windows = [], now = Date.now()) {
  const typical = typicalWeeklyValue(windows, name, now);
  if (typical) return { value: typical.value, kind: "typical", window_count: typical.window_count };
  if (headline?.kind === "settled" && Number(headline.value) > 0) {
    return { value: Number(headline.value), kind: "settled" };
  }
  if (headline && Number(headline.value) > 0) return { value: Number(headline.value), kind: headline.kind || "live" };
  return { value: null, kind: "empty" };
}
