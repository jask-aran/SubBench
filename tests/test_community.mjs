import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { full, machineId, poolCommunity, poolIfDue, sendsPerDay, submit, usable, usableAccounts, usableMix } from "../worker/community.js";
import worker from "../worker/index.js";

const NOW = Date.parse("2027-01-20T12:00:00Z"), DAY = 86400000;
const WEEK = "2027-01-11";

function d1() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../src/subbench/server/schema.sql", import.meta.url), "utf8"));
  const bound = (sql, params) => ({
    all: () => { const rows = db.prepare(sql).all(...params); return { results: rows.map((row) => ({ ...row })) }; },
    first: async () => db.prepare(sql).get(...params) ?? null,
    run: async () => db.prepare(sql).run(...params),
  });
  return { db, DB: {
    prepare: (sql) => ({ ...bound(sql, []), bind: (...params) => bound(sql, params) }),
    batch: async (statements) => statements.map((statement) => statement.all()),
  } };
}
const key = (n) => n.toString(16).padStart(64, "0");
const post = (n, estimates, extra = {}, ip = `10.0.0.${n}`) => new Request("https://x/submit", { method: "POST",
  headers: { authorization: `Bearer ${key(n)}`, "cf-connecting-ip": ip }, body: JSON.stringify({ schema_version: 1, estimates, ...extra }) });
const row = (usd, more = {}) => ({ provider: "claude", plan: "pro", window: "weekly", week: WEEK, estimate_usd: usd, windows: 1, ...more });

const read = async (env) => (await worker.fetch(new Request("https://x/api/community"), env)).json();
const figure = async (env, now = NOW) => { await poolCommunity(env, now); return (await read(env)).products[0]; };

test("the figure is the median of the machines, once five have reported for a week", async () => {
  const env = d1();
  for (const [n, usd] of [[1, 250], [2, 270], [3, 300], [4, 320]]) assert.equal((await submit(post(n, [row(usd)]), env, NOW - 8 * DAY)).status, 200);
  assert.equal(await figure(env), undefined);
  await submit(post(5, [row(1e4)]), env, NOW - 8 * DAY);  // far off, and still one vote
  assert.deepEqual(await figure(env), { provider: "claude", plan: "pro", window: "weekly", machines: 5, estimate_usd: 300, lower_usd: 270, upper_usd: 320, product: "Claude Pro" });
  const { series, machines } = await read(env);
  assert.equal(machines, 5);
  assert.deepEqual(series.map((r) => [r.week, r.estimate_usd, r.machines]), [[WEEK, 300, 5]]);
  await poolCommunity(env, NOW + 60 * DAY);
  assert.deepEqual(((await read(env)).series.length), 1, "the week stays on the chart after the machines are gone");
});

test("everyone's median moves the figure, the owner's machine being one vote", async () => {
  const env = { ...d1(), OWNER_MACHINES: await machineId(key(1)) };
  await submit(post(1, [row(300)]), env, NOW);  // counted at once
  for (const n of [2, 3, 4, 5, 6]) await submit(post(n, [row(400 + n)]), env, NOW - 8 * DAY);
  assert.equal((await figure(env)).estimate_usd, 403.5);
});

test("new machines cannot outvote the established ones, however many they are", async () => {
  const env = d1();
  for (let n = 1; n <= 6; n++) assert.equal((await submit(post(n, [row(300 + n, { week: "2026-12-14" })]), env, NOW - 31 * DAY)).status, 200);
  for (let n = 1; n <= 6; n++) await submit(post(n, [row(300 + n)]), env, NOW - DAY);
  const before = await figure(env);
  assert.equal(before.estimate_usd, 303.5);
  for (let n = 10; n < 60; n++) await submit(post(n, [row(5000)]), env, NOW - DAY);
  assert.deepEqual(await figure(env), before, "a day old");
  assert.deepEqual(await figure(env, NOW + 8 * DAY), before, "a week old, and far from the rest");
  for (let n = 70; n < 74; n++) await submit(post(n, [row(320)]), env, NOW);
  assert.equal((await figure(env, NOW + 8 * DAY)).machines, 10, "honest newcomers join");
});

test("one network adds two machines a day, and its address is not kept", async () => {
  const env = d1();
  const from = (n, now = NOW) => submit(post(n, [row(300)], {}, "203.0.113.9"), env, now);
  assert.deepEqual([(await from(1)).status, (await from(2)).status, (await from(3)).status], [200, 200, 429]);
  assert.equal((await from(1)).status, 200, "a machine it already knows is not new");
  const v6 = (n, tail) => submit(post(n, [row(300)], {}, `2001:db8:1:2:${tail}`), env, NOW);
  assert.deepEqual([(await v6(4, "a::1")).status, (await v6(5, "b::1")).status, (await v6(6, "c::1")).status], [200, 200, 429]);
  assert.doesNotMatch(JSON.stringify(env.db.prepare("SELECT * FROM community_networks").all()), /203\.0|2001:/);
  assert.equal((await from(3, NOW + DAY)).status, 200);
  await poolCommunity(env, NOW + DAY);
  assert.equal(env.db.prepare("SELECT COUNT(*) n FROM community_networks WHERE day = '2027-01-20'").get().n, 0);
  assert.equal(env.db.prepare("SELECT COUNT(*) n FROM community_days WHERE day = '2027-01-20'").get().n, 0);
});

test("nothing that could name a person or a time is stored", async () => {
  const env = d1();
  await submit(post(1, [row(300, { account_id: "secret", email: "a@b.c" })], { host: "secret" }), env, NOW);
  const stored = ["community_machines", "community_estimates", "community_days"].map((t) => env.db.prepare(`SELECT * FROM ${t}`).all());
  assert.doesNotMatch(JSON.stringify(stored), /secret|a@b|T\d\d:|0000001"/);
  assert.equal(stored[0][0].machine, await machineId(key(1)));
});

test("one machine cannot change another, sends only so often, and can be forgotten", async () => {
  const env = d1();
  await submit(post(1, [row(300)]), env, NOW);
  await submit(post(2, [row(9)]), env, NOW);
  assert.equal((await submit(post(1, [row(310)]), env, NOW)).status, 200);
  env.db.exec("UPDATE community_machines SET sent = 25");
  const refused = await submit(post(1, [row(320)]), env, NOW);
  assert.deepEqual([refused.status, refused.headers.get("retry-after")], [429, String(12 * 3600)]);
  assert.deepEqual(env.db.prepare("SELECT estimate_usd u FROM community_estimates ORDER BY u").all().map((r) => r.u), [9, 310]);
  assert.deepEqual(await (await submit(post(1, []), env, NOW)).json(), { deleted: true });
  assert.equal(env.db.prepare("SELECT COUNT(*) n FROM community_machines").get().n, 1);
  await poolCommunity(env, NOW + 40 * DAY);
  assert.equal(env.db.prepare("SELECT (SELECT COUNT(*) FROM community_machines) + (SELECT COUNT(*) FROM community_estimates) n").get().n, 0);
});

test("the public cannot use up the day's writes", async () => {
  const env = d1();
  await submit(post(1, [row(300)]), env, NOW);
  env.db.exec("UPDATE community_days SET rows = 39998");
  const refused = await submit(post(1, [row(301)]), env, NOW);
  assert.deepEqual([refused.status, refused.headers.get("retry-after")], [503, String(12 * 3600)], "until 00:00 UTC");
  assert.deepEqual([await full(env, NOW), await full(env, NOW + DAY)], [true, false], "and the owner is told (scripts/usage.mjs)");
  const limited = await submit(post(1, [row(301)]), { ...env, SUBMIT_LIMIT: { limit: async () => ({ success: false }) } }, NOW);
  assert.deepEqual([limited.status, limited.headers.get("retry-after")], [429, "60"], "a busy address waits a minute, not a day");
  env.db.exec("UPDATE community_days SET rows = 0, machines = 500");
  assert.equal((await submit(post(2, [row(300)]), env, NOW)).status, 503);
  assert.equal((await submit(post(1, [row(301)]), env, NOW)).status, 200);
});

test("only what changed is written, and counted", async () => {
  const env = d1();
  const counted = () => env.db.prepare("SELECT rows FROM community_days").get().rows;
  await submit(post(1, [row(300), row(400, { week: "2027-01-18" })]), env, NOW);
  assert.equal(counted(), 5);
  await submit(post(1, [row(300), row(410, { week: "2027-01-18" })]), env, NOW);
  assert.equal(counted(), 8);
});

test("junk is refused before the database is read", async () => {
  const env = { DB: { prepare() { throw new Error("read"); }, batch() { throw new Error("read"); } } };
  const status = async (request, more = {}) => (await submit(request, { ...env, ...more }, NOW)).status;
  assert.equal(await status(new Request("https://x/submit", { method: "POST", body: "{}" })), 401);
  assert.equal(await status(post(1, [], { schema_version: 2 })), 400);
  assert.equal(await status(post(1, [row(1)], { pad: "x".repeat(70000) })), 413);
  assert.equal(await status(post(1, [row(1)]), { SUBMIT_LIMIT: { limit: async () => ({ success: false }) } }), 429);
  for (const bad of [{ estimate_usd: -1 }, { estimate_usd: "5" }, { estimate_usd: 1e9 }, { windows: 0 }, { windows: 1.5 }, { week: "2027-01-12" },
    { week: "2027-02-01" }, { window: "daily" }, { plan: 5 }]) assert.equal(await status(post(1, [row(1, bad)])), 400, JSON.stringify(bad));
  assert.equal(await status(post(1, Array(61).fill(row(1)))), 400);
});

test("only known plans are kept, so no text of a stranger reaches the page", () => {
  const rows = usable({ schema_version: 1, estimates: [row(1), row(2, { plan: "max_5x+fable" }), row(3, { plan: "<b>x" }), row(4, { plan: "pro+x" }),
    row(5, { plan: "pro+fable+fable" }), row(6, { provider: "constructor" }), row(7, { week: "2026-11-02" })] }, NOW);
  assert.deepEqual(rows.map((r) => r[4]), [1, 2]);
});

test("a full report is taken from the owner's machines only", async () => {
  const env = { ...d1(), OWNER_MACHINES: `other,${await machineId(key(7))}` };
  const push = (authorization) => worker.fetch(new Request("https://x/ingest", { method: "POST", headers: { authorization }, body: "not json" }), env);
  assert.equal((await push(`Bearer ${key(7)}`)).status, 400);  // past the door
  assert.equal((await push(`Bearer ${key(8)}`)).status, 401);
  assert.equal((await push("Bearer undefined")).status, 401);
});

test("a database out of its daily limit is an answer to wait for, not a crash", async () => {
  const answer = await submit(post(1, [row(300)]), { DB: { prepare: () => ({ bind: () => ({}) }), batch: async () => { throw new Error("D1_ERROR: exceeded"); } } }, NOW);
  assert.deepEqual([answer.status, answer.headers.get("retry-after")], [503, String(12 * 3600)]);
});

test("machines send often while they are few, and less as they become many", async () => {
  assert.deepEqual([0, 100, 1000, 2000, 5000, 1e6].map(sendsPerDay), [24, 24, 5, 2, 1, 1]);
  const env = d1();
  assert.equal((await (await submit(post(1, [row(300)]), env, NOW)).json()).next_after, 3600);
  await poolCommunity(env, NOW);
  env.db.exec("UPDATE community_state SET machines = 2000");
  assert.equal((await (await submit(post(1, [row(301)]), env, NOW)).json()).next_after, 43200);
});

test("pooling runs when there is something new and the day's reads allow it", async () => {
  const env = d1(), MINUTE = 60000;
  await submit(post(1, [row(300)]), env, NOW);
  assert.equal(await poolIfDue(env, NOW), true);
  assert.equal(await poolIfDue(env, NOW + 10 * MINUTE), false, "nothing new");
  await submit(post(1, [row(301)]), env, NOW + 11 * MINUTE);
  assert.equal(await poolIfDue(env, NOW + 20 * MINUTE), true);
  env.db.exec("UPDATE community_state SET reads = 1500000, last_reads = 600000");
  await submit(post(1, [row(302)]), env, NOW + 21 * MINUTE);
  assert.equal(await poolIfDue(env, NOW + 30 * MINUTE), false, "past the day's reads");
  assert.equal(await poolIfDue(env, NOW + 12 * 60 * MINUTE + MINUTE), false, "a new day with nothing new spends nothing yet");
  assert.equal(await poolIfDue(env, NOW + 25 * 60 * MINUTE), true, "at least once a day");
});

test("the model mix is the average of the machines, and names only what several use", async () => {
  const env = d1();
  const mix = (share, provider = "claude") => ({ models: [{ provider, week: WEEK, share }] });
  for (let n = 1; n <= 6; n++) {
    const share = n === 6 ? { "claude-opus-5-6": 40, "claude-is-a-scam": 60 } : { "claude-opus-5-6": 80, "claude-haiku-5-5": 20 };
    assert.equal((await submit(post(n, [row(300)], mix(share)), env, NOW - 8 * DAY)).status, 200);
  }
  await poolCommunity(env, NOW);
  assert.deepEqual((await read(env)).models, [
    { provider: "claude", week: WEEK, model: "claude-opus-5-6", percent: 73.3, machines: 6 },
    { provider: "claude", week: WEEK, model: "claude-haiku-5-5", percent: 16.7, machines: 6 }]);
  const kept = (share) => usableMix({ models: [{ provider: "claude", week: WEEK, share }] }, NOW);
  assert.deepEqual(kept({ "claude-opus-5-6": 99, "<b>gpt": 1 }), [["claude", WEEK, '{"claude-opus-5-6":99}']]);
  for (const bad of [{ "claude-a": 0 }, { "claude-a": 1.5 }, { "claude-a": 101 }, { "claude-a": 90, "claude-b": 90 }, [], "x"]) assert.equal(kept(bad), null);
});

test("a page needs one request, and the last answer stands in for a database at its limit", async () => {
  const store = new Map();
  globalThis.caches = { default: { match: async (request) => store.get(request.url)?.clone(), put: async (request, response) => { store.set(request.url, response); } } };
  try {
    const env = d1(), waiting = [], context = { waitUntil: (promise) => waiting.push(promise) };
    env.db.exec("INSERT INTO agents (agent_id, first_seen, last_seen, readings) VALUES ('a', '', '', 7)");
    env.db.exec(`INSERT INTO reports VALUES ('a', 'site', '2027-01-20T11:00:00Z', '{"products":[1]}')`);
    const get = async (env) => (await worker.fetch(new Request("https://x/api/site"), env, context)).json();
    const first = await get(env);
    assert.deepEqual([first.owner, first.community.needed, first.health], [{ products: [1] }, 5, { last_report_at: "2027-01-20T11:00:00Z", entitlement_rows: 7 }]);
    await Promise.all(waiting);
    const down = { DB: { prepare: () => ({}), batch: async () => { throw new Error("limit"); } } };
    assert.deepEqual(await get(down), first, "from the cache");
    store.delete("https://x/api/site?fresh");
    assert.deepEqual(await get(down), first, "from the day-old copy");
  } finally {
    delete globalThis.caches;
  }
});

const account = (n) => n.toString(16).padStart(32, "a");

test("an account's machines swap encrypted spend, and nobody else gets it", async () => {
  const env = d1();
  const send = async (n, on, usage, estimates = [row(300)]) => (await submit(post(n, estimates, { accounts: { claude: account(on) }, ...(usage && { usage: { claude: usage } }) }), env, NOW)).json();
  assert.deepEqual((await send(1, 7)).peers, {}, "alone");
  assert.deepEqual((await send(2, 7, undefined, [])).peers, { claude: { count: 1, usage: [] } }, "one without a figure yet still joins");
  assert.deepEqual((await send(1, 7, "c2VhbGVk")).peers, { claude: { count: 1, usage: [] } });
  assert.deepEqual((await send(2, 7, "b3RoZXI=")).peers, { claude: { count: 1, usage: ["c2VhbGVk"] } });
  assert.deepEqual((await send(3, 8)).peers, {}, "another account");
  const kept = () => env.db.prepare("SELECT account, machine FROM community_usage").all().length;
  assert.equal(kept(), 2);
  await send(1, 9);
  assert.equal(kept(), 1, "a machine that changes account takes its spend away");
  assert.deepEqual(await (await submit(post(2, []), env, NOW)).json(), { deleted: true });
  assert.equal(kept(), 0);
  assert.deepEqual((await send(3, 7)).peers, {});
});

test("an account has one vote, however many machines it has", async () => {
  const env = d1();
  const on = (n) => ({ accounts: { claude: account(n) },
    models: [{ provider: "claude", week: WEEK, share: n === 1 ? { "claude-a": 100 } : { "claude-a": 50, "claude-b": 50 } }] });
  for (let n = 11; n < 20; n++) assert.equal((await submit(post(n, [row(900)], on(1)), env, NOW - 8 * DAY)).status, 200);
  for (let n = 2; n <= 4; n++) await submit(post(n, [row(300 + n)], on(n)), env, NOW - 8 * DAY);
  assert.equal(await figure(env), undefined, "twelve machines, four accounts");
  await submit(post(5, [row(305)], on(5)), env, NOW - 8 * DAY);
  const { machines, estimate_usd } = await figure(env);
  assert.deepEqual([machines, estimate_usd], [5, 304]);
  assert.deepEqual((await read(env)).models.map((mix) => [mix.model, mix.percent, mix.machines]), [["claude-a", 60, 5]]);
});

test("account hashes and spend must look like that", () => {
  const ok = { accounts: { claude: account(1) }, usage: { claude: "QUJD" } };
  assert.ok(usableAccounts(ok));
  assert.ok(usableAccounts({}));
  for (const bad of [{ accounts: { claude: "me@example.com" } }, { accounts: { gemini: account(1) } }, { usage: { claude: "QUJD" } }, { accounts: null },
    { ...ok, usage: { claude: "<b>" } }, { ...ok, usage: { claude: "A".repeat(24001) } }, { accounts: { claude: 5 } }]) assert.equal(usableAccounts(bad), null);
});
