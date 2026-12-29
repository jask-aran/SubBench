import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { machineId, poolCommunity, submit, usable } from "../worker/community.js";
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

test("one machine cannot change another, sends at most twice a day, and can be forgotten", async () => {
  const env = d1();
  await submit(post(1, [row(300)]), env, NOW);
  await submit(post(2, [row(9)]), env, NOW);
  assert.equal((await submit(post(1, [row(310)]), env, NOW)).status, 200);
  assert.equal((await submit(post(1, [row(320)]), env, NOW)).status, 429);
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
  assert.equal((await submit(post(1, [row(301)]), env, NOW)).status, 503);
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
  assert.equal(await status(post(1, [row(1)], { pad: "x".repeat(9000) })), 413);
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
