package usage

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"

	"github.com/jask-aran/SubBench/client/py"
)

func readJSON(path string) py.Value {
	data, err := os.ReadFile(path)
	if err != nil {
		return py.Value{}
	}
	value, err := py.Parse(data)
	if err != nil {
		return py.Value{}
	}
	return value
}

// ClaudeState is Claude Code's state file, ~/.claude.json.
func ClaudeState() py.Value { return readJSON(filepath.Join(Home(), ".claude.json")) }

// ActiveAccount is the account a provider's agent is signed in to, or "".
//
// Usage imports and quota readings must carry the same id, because a reading is priced only
// from an import of its own account. Both take it from here.
func ActiveAccount(provider string) string {
	if provider == "claude" {
		return strings.TrimSpace(ClaudeState().Get("oauthAccount").Get("accountUuid").Text())
	}
	tokens := readJSON(AuthFile()).Get("tokens")
	if id := tokens.Get("account_id").Text(); id != "" {
		return id
	}
	// Older auth.json files carry only the id_token, whose claims name the account.
	return JWT(tokens.Get("id_token").Text()).Get("https://api.openai.com/auth").Get("chatgpt_account_id").Text()
}

// JWT is a token's claims, unverified.
func JWT(token string) py.Value {
	parts := strings.Split(token, ".")
	if len(parts) < 2 {
		return py.Value{}
	}
	body, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(parts[1], "="))
	if err != nil {
		return py.Value{}
	}
	claims, err := py.Parse(body)
	if err != nil {
		return py.Value{}
	}
	return claims
}

// Account is what codex-auth's registry says of one account.
type Account struct{ ID, Alias, Email, Plan string }

func LookupAccount(id string) Account {
	for _, entry := range readJSON(RegistryFile()).Get("accounts").Items {
		if entry.Get("chatgpt_account_id").Text() == id {
			clean := func(name string) string {
				if v := entry.Get(name); !v.None() {
					return strings.TrimSpace(v.String())
				}
				return ""
			}
			return Account{id, clean("alias"), clean("email"), clean("plan")}
		}
	}
	return Account{ID: id}
}
