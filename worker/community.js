/*
 * Everyone's measurements. Any collector may send what each of its plans delivered per week
 * and the share of each model, and nothing else: no account, no readings, no times, no token
 * counts. The site's figure for a plan is the median of these once enough machines report it.
 *
 * What is sent cannot be proved: a client can be changed, and so can the logs an unchanged one
 * reads. So the machines are compared with each other. Each has one vote, however much it
 * sends, and a median ignores any minority of false ones. To win, an attacker needs most of
 * the machines, and these make that slow:
 *   - a machine's vote counts after a week, and a network can add only two machines a day;
 *   - for its first month it counts only within half to double of what the established
 *     machines say. The owner's machines are established from the start.
 *
 * A machine is known by a hash of a random key it made for itself. The caller's address limits
 * its rate, in Cloudflare's own counter. For a new machine, a hash of it with that day's random
 * salt is kept until the day is over.
 */
import { productLabel } from "./pooling.js";

const DAY = 86400000;
const PLANS = { claude: new Set(["pro", "max_5x", "max_20x"]), codex: new Set(["go", "plus", "pro"]) };
const SCOPES = new Set(["fable", "opus", "sonnet", "haiku"]);
const WINDOWS = new Set(["weekly", "five_hour"]);
const MAX_BYTES = 8192;
const MAX_ROWS = 60;
const WEEKS = 5;              // how far back a figure may be, and how long one is kept
const MIN_AGE_DAYS = 7;       // before a new machine's vote counts
const ESTABLISHED_DAYS = 30;  // before it counts whatever the others say
const PER_NETWORK = 2;        // new machines a day from one network
export const MIN_MACHINES = 5; // before a figure is shown
// What the public may use a day, together. The Free plan writes 100,000 rows and reads five
// million a day for the whole account. Past this share the public waits until tomorrow, and
// nothing else is affected. How often a machine sends and how often the figures are pooled
// both follow from it, so they slow down as machines join.
export const ROWS_PER_DAY = 40000;
const READS_PER_DAY = 2000000;
export const ROWS_PER_SEND = 6;
const MAX_SENDS = 24;
const MACHINES_PER_DAY = 500;

const MODEL = /^(claude|gpt|codex|o\d)[a-z0-9.-]{0,40}$/;

const json = (payload, status = 200, headers = {}) => new Response(JSON.stringify(payload), {
  status, headers: { "content-type": "application/json; charset=utf-8", ...headers },
});
// The daily limits start again at 00:00 UTC. The collector waits this long, and a random time more.
const tomorrow = (error, status, now) => json({ error }, status, { "retry-after": String(Math.ceil((DAY - (now % DAY)) / 1000)) });
/** How many times a day each machine may send, when there are this many. */
export const sendsPerDay = (machines) => Math.min(MAX_SENDS, Math.max(1, Math.floor(ROWS_PER_DAY / (Math.max(machines, 1) * ROWS_PER_SEND))));
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const hash = async (text) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).slice(0, 16));

export const machineId = (key) => hash(`subbench:machine:${key}`);

export const bearer = (request) => /^Bearer ([0-9a-f]{64})$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? null;

// An IPv6 customer holds a whole /64, so that is what one caller is.
function caller(request) {
  const ip = request.headers.get("cf-connecting-ip") ?? "";
  return ip.includes(":") ? ip.split(":").slice(0, 4).join(":") : ip;
}

/** The usable rows of a submission, or null if it is malformed. A plan this server does not
 *  know yet is left out, so a newer collector still gets its other figures in. */
export function usable(payload, now) {
  if (payload?.schema_version !== 1 || !Array.isArray(payload.estimates) || payload.estimates.length > MAX_ROWS) return null;
  const rows = new Map();
  for (const row of payload.estimates) {
    const { provider, plan, window, week, estimate_usd: usd, windows } = row ?? {};
    if (typeof provider !== "string" || typeof plan !== "string" || !WINDOWS.has(window)
      || typeof usd !== "number" || !(usd >= 0.01 && usd <= 50000)
      || !Number.isInteger(windows) || windows < 1 || windows > 100
      || typeof week !== "string" || !/^\d{4}-\d\d-\d\d$/.test(week)) return null;
    const start = Date.parse(week);
    if (!Number.isFinite(start) || new Date(start).getUTCDay() !== 1 || start > now + DAY) return null;
    const [base, scope, more] = plan.split("+");
    if (start < now - (WEEKS + 1) * 7 * DAY || !Object.hasOwn(PLANS, provider) || !PLANS[provider].has(base)
      || more !== undefined || (scope !== undefined && !SCOPES.has(scope))) continue;
    rows.set([provider, plan, window, week].join("|"), [provider, plan, window, week, usd, windows]);
  }
  return [...rows.values()];
}

/** The usable model shares: one row per provider and week, with its models as JSON. */
export function usableMix(payload, now) {
  const mixes = payload.models ?? [];
  if (!Array.isArray(mixes) || mixes.length > 2 * (WEEKS + 1)) return null;
  const rows = new Map();
  for (const row of mixes) {
    const { provider, week, share } = row ?? {};
    if (typeof week !== "string" || !/^\d{4}-\d\d-\d\d$/.test(week) || !share || typeof share !== "object" || Array.isArray(share)) return null;
    const start = Date.parse(week), entries = Object.entries(share);
    if (!Number.isFinite(start) || new Date(start).getUTCDay() !== 1 || start > now + DAY || entries.length > 30
      || entries.some(([, percent]) => !Number.isInteger(percent) || percent < 1 || percent > 100)
      || entries.reduce((sum, [, percent]) => sum + percent, 0) > 115) return null;  // rounding can pass 100
    if (start < now - (WEEKS + 1) * 7 * DAY || !Object.hasOwn(PLANS, provider)) continue;
    const known = entries.filter(([model]) => MODEL.test(model));
    if (known.length) rows.set(`${provider}|${week}`, [provider, week, JSON.stringify(Object.fromEntries(known))]);
  }
  return [...rows.values()];
}

export async function submit(request, env, now = Date.now()) {
  try {
    return await receive(request, env, now);
  } catch (error) {
    // Most likely the account's daily limit on the database.
    console.error(`submit: ${error.message}`);
    return tomorrow("the database is not available", 503, now);
  }
}

async function receive(request, env, now) {
  if (env.SUBMIT_LIMIT && !(await env.SUBMIT_LIMIT.limit({ key: caller(request) })).success) return json({ error: "too many requests" }, 429, { "retry-after": "60" });
  const key = bearer(request);
  if (!key) return json({ error: "a machine key is needed" }, 401);
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BYTES) return json({ error: "too large" }, 413);
  let payload;
  try {
    const body = await request.text();
    if (body.length > MAX_BYTES) return json({ error: "too large" }, 413);
    payload = JSON.parse(body);
  } catch {
    return json({ error: "body must be JSON" }, 400);
  }
  const rows = usable(payload, now), mixes = rows && usableMix(payload, now);
  if (!rows || !mixes) return json({ error: "not a valid submission" }, 400);

  const machine = await machineId(key), today = day(now);
  const [[known], [budget], stored, storedMix, [state]] = await env.DB.batch([
    env.DB.prepare("SELECT last_day, sent FROM community_machines WHERE machine = ?").bind(machine),
    env.DB.prepare("SELECT machines, rows, salt FROM community_days WHERE day = ?").bind(today),
    env.DB.prepare("SELECT * FROM community_estimates WHERE machine = ?").bind(machine),
    env.DB.prepare("SELECT * FROM community_mix WHERE machine = ?").bind(machine),
    env.DB.prepare("SELECT machines FROM community_state WHERE id = 1"),
  ]).then((results) => results.map((result) => result.results));

  if (!payload.estimates.length) {
    // Sent by `subbench share off`: forget this machine.
    if (known) await env.DB.batch([
      env.DB.prepare("DELETE FROM community_estimates WHERE machine = ?").bind(machine),
      env.DB.prepare("DELETE FROM community_mix WHERE machine = ?").bind(machine),
      env.DB.prepare("DELETE FROM community_machines WHERE machine = ?").bind(machine),
    ]);
    return json({ deleted: true });
  }
  const sends = sendsPerDay(state?.machines ?? 0);
  if (known?.last_day === today && known.sent > sends) return tomorrow("sent enough today", 429, now);
  const id = (row) => row.slice(0, 4).join("|");
  const had = new Map(stored.map((row) => [id([row.provider, row.plan, row.window, row.week]), row]));
  const changed = rows.filter((row) => had.get(id(row))?.estimate_usd !== row[4] || had.get(id(row)).windows !== row[5]);
  const mixHad = new Map(storedMix.map((row) => [`${row.provider}|${row.week}`, row.share]));
  const mixChanged = mixes.filter(([provider, week, share]) => mixHad.get(`${provider}|${week}`) !== share);
  const writes = changed.length + mixChanged.length + (known ? 2 : 3);
  if ((budget?.rows ?? 0) + writes > ROWS_PER_DAY || (!known && (budget?.machines ?? 0) >= MACHINES_PER_DAY)) {
    return tomorrow("full for today", 503, now);
  }
  const salt = budget?.salt ?? hex(crypto.getRandomValues(new Uint8Array(16)));
  const network = known ? null : await hash(`${salt}:${caller(request)}`);
  if (network) {
    const added = await env.DB.prepare("SELECT machines FROM community_networks WHERE day = ? AND network = ?").bind(today, network).first();
    if ((added?.machines ?? 0) >= PER_NETWORK) return tomorrow("enough new machines from this network today", 429, now);
  }
  await env.DB.batch([
    ...(network ? [env.DB.prepare(`INSERT INTO community_networks (day, network, machines) VALUES (?, ?, 1)
      ON CONFLICT (day, network) DO UPDATE SET machines = machines + 1`).bind(today, network)] : []),
    env.DB.prepare(`INSERT INTO community_machines (machine, first_day, last_day, sent) VALUES (?1, ?2, ?2, 1)
      ON CONFLICT (machine) DO UPDATE SET sent = CASE WHEN last_day = ?2 THEN sent + 1 ELSE 1 END, last_day = ?2`).bind(machine, today),
    env.DB.prepare(`INSERT INTO community_days (day, machines, rows, salt) VALUES (?1, ?2, ?3, ?4)
      ON CONFLICT (day) DO UPDATE SET machines = machines + ?2, rows = rows + ?3`).bind(today, known ? 0 : 1, writes, salt),
    ...changed.map((row) => env.DB.prepare(`INSERT INTO community_estimates (machine, provider, plan, window, week, estimate_usd, windows)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (machine, provider, plan, window, week) DO UPDATE SET
      estimate_usd = excluded.estimate_usd, windows = excluded.windows`).bind(machine, ...row)),
    ...mixChanged.map((row) => env.DB.prepare(`INSERT INTO community_mix (machine, provider, week, share) VALUES (?, ?, ?, ?)
      ON CONFLICT (machine, provider, week) DO UPDATE SET share = excluded.share`).bind(machine, ...row)),
  ]);
  return json({ accepted: rows.length, next_after: Math.floor(DAY / 1000 / sends) });
}

// The figure per `keys`: the median of the votes, and the middle half of them as its range. A
// machine's vote is its own average.
const pool = (keys) => {
  const on = (a, b) => keys.map((key) => `${a}.${key} = ${b}.${key}`).join(" AND ");
  const list = keys.join(", ");
  const ranked = (from) => `SELECT *, ROW_NUMBER() OVER (PARTITION BY ${list} ORDER BY value) AS place,
      COUNT(*) OVER (PARTITION BY ${list}) AS n FROM ${from}`;
  const median = "AVG(CASE WHEN place IN ((n + 1) / 2, (n + 2) / 2) THEN value END)";
  return `
    WITH votes AS (
      SELECT ${keys.map((key) => `e.${key}`).join(", ")}, SUM(e.estimate_usd * e.windows) / SUM(e.windows) AS value,
             MAX(m.first_day <= ?3 OR instr(?4, m.machine) > 0) AS established
        FROM community_estimates e JOIN community_machines m ON m.machine = e.machine
       WHERE e.week >= ?1 AND (m.first_day <= ?2 OR instr(?4, m.machine) > 0)
       GROUP BY ${keys.map((key) => `e.${key}`).join(", ")}, e.machine
    ), known AS (
      SELECT ${list}, ${median} AS value FROM (${ranked("votes WHERE established")}) GROUP BY ${list}
    ), counted AS (
      SELECT v.* FROM votes v LEFT JOIN known k ON ${on("v", "k")}
       WHERE v.established OR k.value IS NULL OR v.value BETWEEN k.value * 0.5 AND k.value * 2
    )
    SELECT ${list}, MAX(n) AS machines, ${median} AS estimate_usd,
           MIN(CASE WHEN place * 4 >= n THEN value END) AS lower_usd,
           MIN(CASE WHEN place * 4 >= n * 3 THEN value END) AS upper_usd
      FROM (${ranked("counted")}) GROUP BY ${list} HAVING MAX(n) >= ${MIN_MACHINES} ORDER BY ${list}`;
};
const PLAN = ["provider", "plan", "window"];

// Each model's average share per provider and week. A machine that did not use a model counts as
// 0%. A model is named only if enough machines use it, so no single machine can put a name here.
const MIX = `
  WITH votes AS (
    SELECT x.provider, x.week, x.machine, x.share FROM community_mix x JOIN community_machines m ON m.machine = x.machine
     WHERE m.first_day <= ?1 OR instr(?2, m.machine) > 0
  ), machines AS (SELECT provider, week, COUNT(*) AS n FROM votes GROUP BY provider, week)
  SELECT v.provider, v.week, j.key AS model, SUM(j.value) * 1.0 / n.n AS percent, n.n AS machines
    FROM votes v JOIN machines n ON n.provider = v.provider AND n.week = v.week, json_each(v.share) j
   WHERE n.n >= ${MIN_MACHINES} GROUP BY v.provider, v.week, j.key HAVING COUNT(*) >= ${MIN_MACHINES}`;

/** Pool if there is something new and the day's reads allow it: every ten minutes with a few
 *  machines, and down to once a day with thousands. */
export async function poolIfDue(env, now = Date.now()) {
  const today = day(now);
  const [[state], [budget]] = (await env.DB.batch([
    env.DB.prepare("SELECT * FROM community_state WHERE id = 1"),
    env.DB.prepare("SELECT rows FROM community_days WHERE day = ?").bind(today),
  ])).map((result) => result.results);
  const rows = budget?.rows ?? 0, same = state?.day === today;
  const overdue = !state || now - Date.parse(state.pooled_at) >= DAY;
  const fresh = same ? state.rows !== rows : rows > 0;
  if (!overdue && !(fresh && (same ? state.reads : 0) + state.last_reads <= READS_PER_DAY)) return false;
  await poolCommunity(env, now, { rows, reads: same ? state.reads : 0 });
  return true;
}

/** Pool the measurements, and drop the machines that went silent. */
export async function poolCommunity(env, now = Date.now(), spent = { rows: 0, reads: 0 }) {
  const today = day(now), oldest = day(now - WEEKS * 7 * DAY);
  const removed = await env.DB.batch([
    env.DB.prepare("DELETE FROM community_estimates WHERE week < ? OR machine IN (SELECT machine FROM community_machines WHERE last_day < ?)").bind(day(now - (WEEKS + 1) * 7 * DAY), oldest),
    env.DB.prepare("DELETE FROM community_mix WHERE machine IN (SELECT machine FROM community_machines WHERE last_day < ?)").bind(oldest),
    env.DB.prepare("DELETE FROM community_machines WHERE last_day < ?").bind(oldest),
    env.DB.prepare("DELETE FROM community_days WHERE day < ?").bind(today),
    env.DB.prepare("DELETE FROM community_networks WHERE day < ?").bind(today),
  ]);
  const terms = [oldest, day(now - MIN_AGE_DAYS * DAY), day(now - ESTABLISHED_DAYS * DAY), env.OWNER_MACHINES ?? ""];
  const pooled = await env.DB.batch([
    env.DB.prepare(pool(PLAN)).bind(...terms),
    env.DB.prepare(pool([...PLAN, "week"])).bind(...terms),
    env.DB.prepare("SELECT COUNT(*) AS n FROM community_machines"),
    env.DB.prepare(MIX).bind(terms[1], terms[3]),
  ]);
  const [plans, weeks, total, mix] = pooled;
  const reads = [...removed, ...pooled].reduce((sum, result) => sum + (result.meta?.rows_read ?? 0), 0);
  const machines = total.results[0].n;
  // The machines' own rows are deleted after a few weeks; each week's median is kept.
  if (weeks.results.length) await env.DB.batch(weeks.results.map((row) => env.DB.prepare(`
    INSERT INTO community_weeks (provider, plan, window, week, machines, estimate_usd) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (provider, plan, window, week) DO UPDATE SET machines = excluded.machines, estimate_usd = excluded.estimate_usd
    WHERE machines != excluded.machines OR estimate_usd != excluded.estimate_usd`)
    .bind(row.provider, row.plan, row.window, row.week, row.machines, row.estimate_usd)));
  const { results: series } = await env.DB.prepare("SELECT * FROM community_weeks ORDER BY provider, plan, window, week").all();
  const named = (row) => ({ ...row, product: productLabel(row.provider, row.plan) });
  const generatedAt = new Date(now).toISOString();
  const models = mix.results.map((row) => ({ ...row, percent: Math.round(row.percent * 10) / 10 }))
    .sort((a, b) => (a.provider + a.week).localeCompare(b.provider + b.week) || b.percent - a.percent);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO pooled_reports (kind, generated_at, payload) VALUES ('community', ?1, ?2)
      ON CONFLICT (kind) DO UPDATE SET generated_at = ?1, payload = ?2`)
      .bind(generatedAt, JSON.stringify({ products: plans.results.map(named), series: series.map(named), models,
        machines, needed: MIN_MACHINES, generated_at: generatedAt })),
    env.DB.prepare(`INSERT INTO community_state (id, day, machines, rows, reads, last_reads, pooled_at) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6)
      ON CONFLICT (id) DO UPDATE SET day = ?1, machines = ?2, rows = ?3, reads = ?4, last_reads = ?5, pooled_at = ?6`)
      .bind(today, machines, spent.rows, spent.reads + reads, reads, generatedAt),
  ]);
}

export const NOBODY = JSON.stringify({ products: [], series: [], models: [], machines: 0, needed: MIN_MACHINES, generated_at: null });

/** Whether the public's share of the database is used up today. The owner is told (scripts/usage.mjs). */
export async function full(env, now = Date.now()) {
  const row = await env.DB.prepare("SELECT rows FROM community_days WHERE day = ?").bind(day(now)).first();
  return (row?.rows ?? 0) + ROWS_PER_SEND > ROWS_PER_DAY;
}

export async function community(env) {
  const row = await env.DB.prepare("SELECT payload FROM pooled_reports WHERE kind = 'community'").first();
  return new Response(row?.payload ?? NOBODY, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=300" } });
}
