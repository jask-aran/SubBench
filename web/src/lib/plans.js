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

// A week's value over a month, in the same weeks that turn a monthly price into a weekly one.
export const monthValue = (weeklyValue) => weeklyValue * WEEKS_PER_MONTH;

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

// Times when a provider counted usage at a reduced rate, so each limit delivered `factor` times its usual value. Add
// the next one here, with its dates from the provider's own page.
export const PROMOTIONS = [{
  provider: "claude", name: "Holiday promotion", factor: 2, from: "2026-12-21T19:00:00Z", to: "2027-01-04T00:00:00Z",
  url: "https://support.claude.com/en/articles/19096155-holiday-2026-usage-promotion",
}];
const WINDOW_MS = { weekly: 7 * 86400000, five_hour: 5 * 3600000 };

export const activePromotion = (provider, now = Date.now()) =>
  PROMOTIONS.find((p) => p.provider === provider && now >= Date.parse(p.from) && now < Date.parse(p.to)) ?? null;

// The promotion a window ran in, and whether all of the window was inside it. Only then is its value a whole multiple.
export function promotionOf(row) {
  const end = Date.parse(row?.reset_key), start = end - (WINDOW_MS[row?.window] ?? WINDOW_MS.weekly);
  for (const promotion of PROMOTIONS) {
    const from = Date.parse(promotion.from), to = Date.parse(promotion.to);
    if (promotion.provider === row?.provider && start < to && end > from) return { promotion, whole: start >= from && end <= to };
  }
  return null;
}

// The same for a row of the history, where a day of 5-hour limits has a date and no reset time.
export const promotionIn = (row) => promotionOf(row.reset_key ? row : { ...row, reset_key: `${String(row.completed_at).slice(0, 10)}T23:59:59Z` });

// A measured value without its promotion. Null when only a part of the window was in one: no factor gives that back.
export function ordinaryValue(row) {
  const hit = promotionIn(row);
  return !hit ? Number(row.estimate_usd) : hit.whole ? Number(row.estimate_usd) / hit.promotion.factor : null;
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
    rows.push({ at, value, tier: row.tier || null, reset_key: row.reset_key, promoted: promotionOf(row) });
  }
  return rows.sort((a, b) => a.at - b.at);
}

export function typicalWeeklyValue(windows = [], productName, now = Date.now()) {
  const all = recentCompletedWeekly(windows, productName, now);
  // A promotion is not the plan's usual value. Ordinary weeks are used when there are any; without one, the weeks that
  // ran wholly inside the promotion are, each divided by its factor.
  const ordinary = all.filter((row) => !row.promoted);
  const rows = ordinary.length ? ordinary
    : all.filter((row) => row.promoted.whole).map((row) => ({ ...row, value: row.value / row.promoted.promotion.factor }));
  if (!rows.length) return null;
  // Each finished week counts once, so a high-coverage promotion week cannot outvote the
  // ordinary weeks beside it: the median of three weeks ignores one extreme week.
  const values = rows.map((row) => row.value).sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  const value = values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
  return { value, window_count: rows.length, latest_reset: rows[rows.length - 1].reset_key, ...(ordinary.length ? {} : { adjusted: true }) };
}

// The usual 5-hour value when a promotion is among the recent windows, else null: the pooled figure is then right.
export function usualFiveHour(windows = [], productName, now = Date.now()) {
  const rows = (windows || []).filter((row) => row.product === productName && row.window === "five_hour" && row.tier === "confirmed"
    && Number(row.estimate_usd) > 0 && Date.parse(row.reset_key) <= now && Date.parse(row.reset_key) >= now - TYPICAL_PLAN_DAYS * DAY_MS)
    .map((row) => ({ value: Number(row.estimate_usd), promoted: promotionOf(row) }));
  if (!rows.some((row) => row.promoted)) return null;
  const ordinary = rows.filter((row) => !row.promoted).map((row) => row.value);
  const values = (ordinary.length ? ordinary : rows.filter((row) => row.promoted.whole).map((row) => row.value / row.promoted.promotion.factor)).sort((a, b) => a - b);
  if (!values.length) return null;
  const middle = values.length >> 1;
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

// The weekly value a plan contributes to cross-plan comparisons: the median of its
// completed weekly windows from the last 35 days, falling back to the card's settled
// headline when no windows list was supplied, and only then to a live in-progress figure.
export function planWeeklyValue(name, headline, windows = [], now = Date.now()) {
  // Everyone's median is already over the recent weeks.
  if (headline?.row?.machines) return { value: Number(headline.value), kind: "everyone", machines: headline.row.machines };
  const typical = typicalWeeklyValue(windows, name, now);
  if (typical) return { value: typical.value, kind: "typical", window_count: typical.window_count, ...(typical.adjusted ? { adjusted: true } : {}) };
  if (headline?.kind === "settled" && Number(headline.value) > 0) {
    return { value: Number(headline.value), kind: "settled" };
  }
  if (headline && Number(headline.value) > 0) return { value: Number(headline.value), kind: headline.kind || "live" };
  return { value: null, kind: "empty" };
}
