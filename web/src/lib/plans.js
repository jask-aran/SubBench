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


// The latest completed direct weekly window for a product. A live in-progress estimate is
// useful on a card as "now", but it is a projection over a partial week and cannot be
// compared with another plan's settled completed window in a tasks-per-dollar ratio.
export function latestCompletedWeekly(windows = [], productName, now = Date.now()) {
  let best = null;
  for (const row of windows || []) {
    if (String(row.product || "") !== String(productName || "")) continue;
    if (row.window !== "weekly" || String(row.reset_key || "").includes("~via~")) continue;
    const at = Date.parse(row.reset_key);
    const value = Number(row.estimate_usd);
    if (!Number.isFinite(at) || at > now || !(value > 0)) continue;
    if (!best || at > best.at) best = { at, value, tier: row.tier || null };
  }
  return best;
}

// The weekly value a plan contributes to cross-plan comparisons: the pooled settled figure
// when one exists, otherwise its newest completed weekly window (even provisional), and
// only if there is no completed week at all its live in-progress estimate.
export function planWeeklyValue(name, headline, windows = [], now = Date.now()) {
  if (headline?.kind === "settled" && Number(headline.value) > 0) {
    return { value: Number(headline.value), kind: "settled" };
  }
  const completed = latestCompletedWeekly(windows, name, now);
  if (completed) return { value: completed.value, kind: completed.tier === "confirmed" ? "settled" : "completed" };
  if (headline && Number(headline.value) > 0) return { value: Number(headline.value), kind: headline.kind || "live" };
  return { value: null, kind: "empty" };
}
