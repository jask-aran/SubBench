package collect

import (
	"fmt"
	"strings"

	"github.com/jask-aran/SubBench/client/store"
	"github.com/jask-aran/SubBench/client/usage"
)

// Statement is what SubBench reads, keeps and sends (subbench/privacy.py).
func Statement() string {
	var b strings.Builder
	list := func(title string, items ...string) {
		b.WriteString("\n" + title + "\n")
		for _, item := range items {
			b.WriteString("  - " + item + "\n")
		}
	}
	b.WriteString("SubBench privacy\n\nRead on this machine, and only these fields:\n")
	for _, source := range []struct {
		provider string
		fields   []string
	}{
		{"claude", []string{"timestamp", "requestId", "message.id", "message.model", "message.usage (token counts)"}},
		{"codex", []string{"timestamp", "turn_context.model", "token_count totals",
			"OpenCode SQLite: assistant message time, model, token counts and the ChatGPT account id of the OAuth credential"}},
	} {
		b.WriteString("  " + source.provider + ": " + strings.Join(usage.Roots(source.provider), ", ") + "\n")
		for _, field := range source.fields {
			b.WriteString("    - " + field + "\n")
		}
	}
	b.WriteString("\nStored locally: token totals and costs per model, per day and per hour; quota readings;\nderived values.\n")
	b.WriteString("\nNetwork: these hosts and no others:\n")
	host := PushHost()
	for _, known := range Hosts {
		if known[0] != host {
			b.WriteString("  " + known[0] + ": " + known[1] + "\n")
		}
	}
	if host != "" {
		b.WriteString("  " + host + ": this machine's full report, because SUBBENCH_PUSH_URL is set\n")
		list("A full report sends:", "a random collector id (not derived from the machine or the account)",
			"quota readings: provider, plan, window, percent used, reset time, hashed account id",
			"derived values: API-equivalent dollars per window, pooled per product",
			"the model mix per window: model names and token totals")
	}
	if Sharing() {
		list("Shared, when it changes:", "per plan and week: the provider, the plan, the limit, the week, the dollars one full limit delivered, and how many windows that is from",
			"per provider and week: the share of each model, in whole percent",
			"a hash of the account id, so that the machines on one account find each other and have one vote",
			"only if another machine is on the account: the dollars per hour and model, encrypted with a key made from the account id, which the site does not have",
			"a random key this machine made for itself, so that nobody else can change its figures; the site keeps only a hash of it",
			"`subbench share` prints exactly what is sent. `subbench share off` stops it and deletes it from the site")
	} else {
		b.WriteString("\nSharing is off: nothing about your usage leaves this machine.\n")
	}
	list("Never sent:", "prompts, replies, code, file paths, project names or any log text",
		"email addresses, names or the provider's account ids",
		"your Claude or Codex login (each goes only to its own provider, to read the meter)")
	fmt.Fprintf(&b, "\nEvery request is recorded in %s.\n`subbench privacy log` lists them; `subbench privacy preview` prints the next push in full.\n", EgressLog())
	return b.String()
}

// SyncStatus is what each endpoint has acknowledged.
func SyncStatus(db *store.DB) (string, error) {
	rows, err := query(db, `SELECT endpoint, agent_id, COALESCE(last_pushed_at, 'never') AS sent,
		COALESCE(entitlement_cursor, 'nothing yet') AS seen, COALESCE(last_error, 'none') AS error,
		(SELECT COUNT(*) FROM entitlement_snapshots e WHERE s.entitlement_cursor IS NULL OR e.observed_at > s.entitlement_cursor) AS pending
		FROM push_state s`)
	if err != nil {
		return "", err
	}
	if len(rows) == 0 {
		return "Nothing has been sent yet. Endpoint and token are read from " + ConfigPath() + ".\n", nil
	}
	var b strings.Builder
	for _, row := range rows {
		field := func(name string) any { return rowValue(row, name) }
		fmt.Fprintf(&b, "endpoint     %v\nagent        %v\nlast sent    %v\nacknowledged %v\npending      %v reading(s)\nlast error   %v\n",
			field("endpoint"), field("agent_id"), field("sent"), field("seen"), field("pending"), field("error"))
	}
	return b.String(), nil
}
