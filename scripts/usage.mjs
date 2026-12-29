// How much of Cloudflare's daily free limits the account has used, and an issue on GitHub when
// it is close to one. GitHub then mails the owner. This runs in GitHub Actions and not in the
// Worker, because Cloudflare stops the Worker when the limit on requests is reached.
//
//   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... node scripts/usage.mjs [--issue]
//
// The token needs Account Analytics: Read and D1: Read. The limits are per account, so other Workers count.
import { execFileSync } from "node:child_process";
import { ROWS_PER_DAY, ROWS_PER_SEND } from "../worker/community.js";

const LIMITS = { "Worker requests": 100_000, "database rows read": 5_000_000, "database rows written": 100_000 };
const WARN = 0.7;
const TITLE = "Cloudflare limits: action needed";

async function used() {
  const query = `query ($account: string!, $day: Date!) { viewer { accounts(filter: { accountTag: $account }) {
    workersInvocationsAdaptive(limit: 1000, filter: { date: $day }) { sum { requests } }
    d1AnalyticsAdaptiveGroups(limit: 1000, filter: { date: $day }) { sum { rowsRead rowsWritten } } } } }`;
  const response = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST", headers: { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ query, variables: { account: process.env.CLOUDFLARE_ACCOUNT_ID, day: new Date().toISOString().slice(0, 10) } }),
  });
  const { data, errors } = await response.json();
  if (!data || errors?.length) throw new Error(`Cloudflare did not give the usage: ${JSON.stringify(errors ?? response.status)}`);
  const account = data.viewer.accounts[0];
  const sum = (rows, field) => rows.reduce((total, row) => total + row.sum[field], 0);
  return {
    "Worker requests": sum(account.workersInvocationsAdaptive, "requests"),
    "database rows read": sum(account.d1AnalyticsAdaptiveGroups, "rowsRead"),
    "database rows written": sum(account.d1AnalyticsAdaptiveGroups, "rowsWritten"),
  };
}

const lines = [];
for (const [name, count] of Object.entries(await used())) {
  const share = count / LIMITS[name];
  console.log(`${name}: ${count.toLocaleString("en")} of ${LIMITS[name].toLocaleString("en")} (${(share * 100).toFixed(1)}%)`);
  if (share >= WARN) lines.push(`- **${name}** are at ${Math.round(share * 100)}% of the free daily limit.${share >= 1 ? " Cloudflare refuses them until 00:00 UTC." : ""}`);
}
// The database is read through Cloudflare's API: Bot Fight Mode refuses GitHub's machines on the site itself.
const state = await fetch(`https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/d1/database/0f4f6728-405c-4594-b627-7a9a2e3875e7/query`, {
  method: "POST", headers: { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`, "content-type": "application/json" },
  body: JSON.stringify({ sql: "SELECT (SELECT rows FROM community_days WHERE day = date('now')) AS rows, (SELECT pooled_at FROM community_state) AS pooled_at" }),
}).then((response) => response.json());
const row = state.result?.[0]?.results?.[0];
console.log(row ? `submissions today: ${row.rows ?? 0} rows, last pooled ${row.pooled_at}` : `the database did not answer: ${JSON.stringify(state.errors)}`);
if (!row) lines.push(`- The database did not answer: ${JSON.stringify(state.errors)}`);
else {
  if (row.rows + ROWS_PER_SEND > ROWS_PER_DAY) lines.push("- **Public submissions** have used their share of the database today, so collectors wait until tomorrow. `ROWS_PER_DAY` in `worker/community.js` is that share.");
  // The Worker pools at least once a day.
  if (Date.now() - Date.parse(row.pooled_at) > 26 * 3600000) lines.push(`- **The Worker** has not pooled the figures since ${row.pooled_at}, so it is probably not running.`);
}

if (process.argv.includes("--issue")) {
  const gh = (...args) => execFileSync("gh", args, { encoding: "utf8" }).trim();
  const open = gh("issue", "list", "--state", "open", "--search", `"${TITLE}" in:title`, "--json", "number", "--jq", ".[0].number // empty");
  if (lines.length && !open) {
    // An assignment notifies the owner even if they do not watch the repository.
    gh("issue", "create", "--title", TITLE, "--assignee", process.env.GITHUB_REPOSITORY_OWNER,
      "--body", `${lines.join("\n")}\n\nThe limits start again at 00:00 UTC. The Workers Paid plan ($5 a month) removes the daily limits. This issue closes itself when usage is normal again.`);
  } else if (!lines.length && open) {
    gh("issue", "close", open, "--comment", "Usage is normal again.");
  }
}
