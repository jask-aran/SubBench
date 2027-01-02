// The site's display rules live in plain modules (web/src/lib) that the Solid pages render, so the rules are tested
// here directly under Node with no browser and no build. Each test is a rule the page must keep, carried over from
// the single-page dashboard this site replaced.
import assert from "node:assert/strict";
import test from "node:test";

import { visibleEstimates, trendPoints, summaryCards, headline, modelTotals, mixByWindow, freshness, settled, STALE_AFTER_MS }
  from "../web/src/lib/value.js";
import { money, range, ago } from "../web/src/lib/format.js";

const DAY = 86400000;
const past = (days) => new Date(Date.now() - days * DAY).toISOString();

function windowRow(overrides = {}) {
  return {
    provider: "codex", plan: "plus", product: "ChatGPT Plus", account_id: "acct-A", window: "weekly",
    reset_key: past(3), estimate_usd: 100, covered_quota_percent: 60, tier: "confirmed", ...overrides,
  };
}

function trendRow(overrides = {}) {
  return {
    product: "ChatGPT Plus", provider: "codex", plan: "plus", window: "weekly",
    period_start: new Date(Date.now() - 7 * DAY).toISOString().slice(0, 10),
    estimate_usd: 100, window_count: 2, account_count: 2, ...overrides,
  };
}

const limit = (card, key) => card.limits.find((item) => item.window.key === key);

test("one series per product, whatever the accounts behind it", () => {
  const points = trendPoints([
    trendRow({ period_start: "2026-08-03", estimate_usd: 105 }),
    trendRow({ period_start: "2026-08-10", estimate_usd: 152, window_count: 3 }),
    trendRow({ product: "Claude", provider: "claude", plan: null, period_start: "2026-08-10", estimate_usd: 300 }),
  ]);
  assert.deepEqual([...new Set(points.map((p) => p.product))].sort(), ["ChatGPT Plus", "Claude"]);
  assert.deepEqual(points.map((p) => p.completed_ms), [...points.map((p) => p.completed_ms)].sort((a, b) => a - b));
});

test("a trend point without a value or a date is dropped", () => {
  assert.equal(trendPoints([trendRow({ estimate_usd: 0 }), trendRow({ period_start: "not a date" })]).length, 0);
});

test("the headline value is the pooled product figure, not one account's window", () => {
  const [card] = summaryCards(
    [{ product: "ChatGPT Plus", window: "weekly", estimate_usd: 128, lower_usd: 120, upper_usd: 140, window_count: 2, account_count: 2 }],
    [windowRow({ account_id: "acct-A", estimate_usd: 105 }), windowRow({ account_id: "acct-B", estimate_usd: 152 })],
  );
  assert.equal(limit(card, "weekly").state, "settled");
  assert.equal(limit(card, "weekly").row.estimate_usd, 128);
  assert.equal(headline(card).value, 128);
});

test("product names come from the payload, so a new plan names itself", () => {
  const rows = visibleEstimates([windowRow({ plan: "pro", product: "ChatGPT Pro" })]);
  assert.equal(rows[0].product, "ChatGPT Pro");
});

test("open, unconfirmed, converted and empty windows are all excluded", () => {
  const rows = visibleEstimates([
    windowRow({ reset_key: past(-2) }),
    windowRow({ tier: "likely" }),
    windowRow({ tier: "provisional" }),
    windowRow({ reset_key: past(3) + "~via~five_hour" }),
    windowRow({ estimate_usd: 0 }),
  ]);
  assert.equal(rows.length, 0);
});

// A product that vanishes is indistinguishable from one nobody is watching.
test("a measured product with nothing confirmed still gets a card", () => {
  const cards = summaryCards([], [windowRow({ product: "Claude Pro", tier: "provisional" })]);
  assert.deepEqual(cards.map((c) => c.name), ["Claude Pro"]);
  assert.equal(limit(cards[0], "weekly").state, "empty");
  assert.equal(headline(cards[0]), null);
});

test("a product with a figure for one limit and not the other shows both", () => {
  const [card] = summaryCards(
    [{ product: "Claude Pro", window: "five_hour", estimate_usd: 31, window_count: 1, account_count: 1 }],
    [windowRow({ product: "Claude Pro", window: "weekly", tier: "provisional" })],
  );
  assert.equal(limit(card, "five_hour").state, "settled");
  assert.equal(limit(card, "weekly").state, "empty");
});

test("a settled figure carries the range it is settled to", () => {
  const [card] = summaryCards(
    [{ product: "ChatGPT Plus", window: "weekly", estimate_usd: 152, lower_usd: 136, upper_usd: 160, window_count: 3, account_count: 2 }],
    [windowRow()],
  );
  assert.equal(money(limit(card, "weekly").row.estimate_usd), "$152");
  assert.equal(range(limit(card, "weekly").row), "$136–$160");
});

test("a likely window is a range with no invented figure", () => {
  const [card] = summaryCards([], [windowRow({ product: "Claude Pro", window: "five_hour" })],
    [{ product: "Claude Pro", window: "five_hour", estimate_usd: 31.85, lower_usd: 21.5, upper_usd: 44.56, window_count: 2, account_count: 1 }]);
  const five = limit(card, "five_hour");
  assert.equal(five.state, "range");
  assert.equal(range(five.row), "$21.50–$44.56");
});

test("the in progress figure appears beside a settled one", () => {
  const [card] = summaryCards(
    [{ product: "ChatGPT Plus", window: "weekly", estimate_usd: 152, lower_usd: 136, upper_usd: 160, window_count: 3, account_count: 2 }],
    [windowRow()], [],
    [{ product: "ChatGPT Plus", window: "weekly", estimate_usd: 93, lower_usd: 81, upper_usd: 106, window_count: 2, account_count: 2, covered_quota_percent: 41.4 }]);
  const weekly = limit(card, "weekly");
  assert.equal(weekly.state, "settled");
  assert.equal(weekly.live.estimate_usd, 93);
});

test("the headline falls back to the in progress weekly figure, never to a 5-hour one", () => {
  const [card] = summaryCards(
    [{ product: "Claude Pro", window: "five_hour", estimate_usd: 31, window_count: 1, account_count: 1 }],
    [windowRow({ product: "Claude Pro" })], [],
    [{ product: "Claude Pro", window: "weekly", estimate_usd: 250, lower_usd: 200, upper_usd: 300, window_count: 1, account_count: 1, covered_quota_percent: 30 }]);
  assert.deepEqual([headline(card).kind, headline(card).value], ["live", 250]);
});

test("model totals count weekly windows only, so contained 5-hour tokens are not counted twice", () => {
  const rows = [
    { provider: "claude", window: "weekly", resets_at: "2026-08-08T00:00:00Z", model: "claude-opus-5", total_tokens: 900 },
    { provider: "claude", window: "weekly", resets_at: "2026-08-08T00:00:00Z", model: "claude-sonnet-5", total_tokens: 100 },
    { provider: "claude", window: "five_hour", resets_at: "2026-08-07T05:00:00Z", model: "claude-opus-5", total_tokens: 500 },
  ];
  const totals = modelTotals(rows);
  assert.equal(totals[0].model, "claude-opus-5");
  assert.equal(totals[0].tokens, 900);
  assert.equal(Math.round(totals[0].share * 100), 90);
});

test("the mix chart gives each window its parts, newest last", () => {
  const rows = [
    { provider: "codex", window: "weekly", resets_at: "2026-08-15", model: "a", total_tokens: 3 },
    { provider: "codex", window: "weekly", resets_at: "2026-08-08", model: "a", total_tokens: 1 },
    { provider: "codex", window: "weekly", resets_at: "2026-08-08", model: "b", total_tokens: 3 },
  ];
  const mix = mixByWindow(rows, { provider: "codex" });
  assert.deepEqual(mix.map((w) => w.resets_at), ["2026-08-08", "2026-08-15"]);
  assert.deepEqual(mix[0].parts.map((p) => p.model), ["b", "a"]);
});

test("a stale report never looks current, and demo data says so", () => {
  const now = Date.now();
  assert.equal(freshness({ last_report_at: new Date(now - 10 * 60000).toISOString() }, now).state, "live");
  assert.equal(freshness({ last_report_at: new Date(now - STALE_AFTER_MS - 60000).toISOString() }, now).state, "stale");
  assert.equal(freshness({ last_report_at: null }, now).state, "stale");
  assert.equal(freshness({ demo: true, last_report_at: new Date(now).toISOString() }, now).state, "demo");
  assert.equal(freshness(null, now).state, "down");
});

test("a reset in the future or a converted key is not settled", () => {
  assert.equal(settled(past(-1)), false);
  assert.equal(settled(past(1) + "~via~five_hour"), false);
  assert.equal(settled(past(1)), true);
});

test("money groups thousands and keeps cents under 100", () => {
  assert.deepEqual([money(1559.4), money(128), money(48.08), money(Number.NaN)], ["$1,559", "$128", "$48.08", "—"]);
  assert.equal(ago(null), "never");
});

test("everyone's figures replace the owner's where enough machines report a plan", async () => {
  const { withEveryone, summaryCards, headline } = await import("../web/src/lib/value.js");
  const { planWeeklyValue } = await import("../web/src/lib/plans.js");
  const own = (product, usd) => ({ provider: "claude", product, window: "weekly", estimate_usd: usd, lower_usd: usd, upper_usd: usd });
  const history = { windows: [{ ...own("Claude Pro", 300), reset_key: new Date(Date.now() - 86400000).toISOString() }],
    products: [own("Claude Pro", 300), own("Claude", 50)], products_open: [own("Claude Pro", 280)],
    product_series: [{ ...own("Claude Pro", 290), period_start: "2027-01-04" }, { ...own("Claude Pro", 300), period_start: "2027-01-11" }] };
  const community = { products: [{ ...own("Claude Pro", 420), machines: 9 }, { ...own("Claude Max 20X", 4000), machines: 6 }],
    series: [{ ...own("Claude Pro", 410), week: "2027-01-11", machines: 9 }] };
  const merged = withEveryone(history, community);
  const cards = summaryCards(merged.products, merged.windows, merged.products_likely, merged.products_open);
  const value = (name) => planWeeklyValue(name, headline(cards.find((card) => card.name === name)), merged.windows);
  assert.deepEqual(value("Claude Pro"), { value: 420, kind: "everyone", machines: 9 });
  assert.equal(value("Claude Max 20X").value, 4000);
  assert.equal(value("Claude").value, 50);
  assert.deepEqual(merged.product_series.map((row) => [row.period_start, row.estimate_usd]), [["2027-01-04", 290], ["2027-01-11", 410]]);
  assert.equal(withEveryone(history, null), history);
  assert.deepEqual(merged.windows.map((row) => [row.product, row.reset_key, row.estimate_usd, row.machines]), [["Claude Pro", "2027-01-11", 410, 9]]);
});

test("everyone's model mix replaces the owner's per provider", async () => {
  const { mixOfEveryone, mixByWindow } = await import("../web/src/lib/value.js");
  const own = [{ provider: "claude", window: "weekly", resets_at: "2027-01-12", model: "a", total_tokens: 5 }, { provider: "codex", window: "weekly", resets_at: "2027-01-12", model: "b", total_tokens: 7 }];
  const rows = mixOfEveryone(own, { models: [{ provider: "claude", week: "2027-01-11", model: "c", percent: 75, machines: 6 }, { provider: "claude", week: "2027-01-11", model: "d", percent: 25, machines: 6 }] });
  assert.deepEqual(mixByWindow(rows, { provider: "claude" })[0].parts.map((part) => [part.model, part.share]), [["c", 0.75], ["d", 0.25]]);
  assert.deepEqual(rows.filter((row) => row.provider === "codex"), [own[1]]);
  assert.deepEqual(mixOfEveryone(own, null), own);
});

import { valueLines } from "../web/src/lib/value.js";

test("a value line has each confirmed week, then what is not confirmed yet, and the week that runs", () => {
  const now = Date.parse("2027-01-02T00:00:00Z");
  const week = (reset_key, tier, estimate_usd, coverage_percent = 100, product = "Max") => ({ provider: "claude", product, window: "weekly", reset_key, tier, estimate_usd, coverage_percent });
  const windows = [
    week("2026-11-02T19:00:00Z", "confirmed", 10), week("2026-11-09T19:00:00Z", "likely", 99), week("2026-11-16T19:00:00Z", "confirmed", 11),
    week("2026-12-21T19:00:00Z", "provisional", 5, 20), week("2026-12-28T19:00:00Z", "provisional", 20),
    week("2027-01-04T19:00:00Z", "provisional", 22, 30), week("2027-01-04T19:00:00Z", "provisional", 3, 10, "Pro"),
  ];
  const { gap, lines } = valueLines({ windows }, "weekly", now);
  assert.deepEqual(lines.map((line) => line.name), ["Max"]);
  assert.deepEqual(lines[0].points.map((p) => [p.row.estimate_usd, p.open]), [[10, false], [11, false], [20, true], [22, true]]);
  assert.equal(lines[0].points.at(-1).at, now);
  const [, b, c] = lines[0].points;
  assert.ok(b.at - lines[0].points[0].at <= gap && c.at - b.at > gap, "one week missed joins; five do not");
});
