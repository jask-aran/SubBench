// How much of Cloudflare's daily free limits the account has used, and an issue on GitHub when
// it is close to one. GitHub then mails the owner. This runs in GitHub Actions and not in the
// Worker, because Cloudflare stops the Worker when the limit on requests is reached.
//
//   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... node scripts/usage.mjs [--issue]
//
// The token needs Account Analytics: Read. The limits are per account, so other Workers count.
import { execFileSync } from "node:child_process";

const LIMITS = { "Worker requests": 100_000, "database rows read": 5_000_000, "database rows written": 100_000 };
const WARN = 0.7;
const TITLE = "Cloudflare limits: action needed";
const SITE = "https://subbench.jask-aran.com";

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
const answer = await fetch(`${SITE}/api/health`, { headers: { "user-agent": "subbench-usage-check" } }).catch((error) => ({ status: String(error.cause ?? error) }));
console.log(`site status: ${answer.status}, cf-mitigated: ${answer.headers?.get("cf-mitigated")}`);
const site = answer.ok ? await answer.json() : null;
if (!site) lines.push(`- ${SITE} does not answer.`);
else if (site.submissions_full) lines.push("- **Public submissions** have used their share of the database today, so collectors wait until tomorrow. `ROWS_PER_DAY` in `worker/community.js` is that share.");
console.log(site ? `site answers${site.submissions_full ? ", submissions full for today" : ""}` : "site does not answer");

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
