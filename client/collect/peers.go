package collect

import (
	"bytes"
	"compress/gzip"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"

	"github.com/jask-aran/SubBench/client/py"
	"github.com/jask-aran/SubBench/client/store"
	"github.com/jask-aran/SubBench/client/usage"
)

// Machines on one account find each other through the site and swap their hourly spend, so
// that each can count all of it (store/peers.go). The site gets two things it cannot read: a
// hash of the account id, and the spend, encrypted with a key made from the account id. Only
// a machine that is signed in to the account can make either.

const (
	usageBlock = 4096      // the size of the spend is rounded up to this, to say less about it
	usageLimit = 24000     // characters, as worker/community.js allows
	peersKey   = "peers."  // meta, per provider: how many other machines the site knows, and the account
	usageKey   = "shared." // meta, per provider: the digest of the spend that the site has
)

func accountHash(purpose, provider, account string) [32]byte {
	return sha256.Sum256([]byte("subbench:" + purpose + ":" + provider + ":" + strings.ToLower(account)))
}

// AccountID is how the site knows an account.
func AccountID(provider, account string) string {
	sum := accountHash("account", provider, account)
	return hex.EncodeToString(sum[:16])
}

func sealer(provider, account string) (cipher.AEAD, error) {
	key := accountHash("usage", provider, account)
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// hourlySpend is what a machine sends the others. An entry is hours after From, then cents.
type hourlySpend struct {
	Machine string
	From    int64
	Models  map[string][][2]int64
}

func seal(provider, account string, spend hourlySpend) (string, error) {
	aead, err := sealer(provider, account)
	if err != nil {
		return "", err
	}
	text, err := json.Marshal(spend)
	if err != nil {
		return "", err
	}
	var packed bytes.Buffer
	w, _ := gzip.NewWriterLevel(&packed, gzip.BestCompression) // the level is a valid one
	if _, err := w.Write(text); err != nil {
		return "", err
	}
	if err := w.Close(); err != nil {
		return "", err
	}
	packed.Write(make([]byte, usageBlock-packed.Len()%usageBlock))
	nonce := make([]byte, aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(aead.Seal(nonce, nonce, packed.Bytes(), nil)), nil
}

func unseal(provider, account, text string) (spend hourlySpend, err error) {
	aead, err := sealer(provider, account)
	if err != nil {
		return spend, err
	}
	sealed, err := base64.StdEncoding.DecodeString(text)
	if err != nil || len(sealed) < aead.NonceSize() {
		return spend, errors.New("not a sealed message")
	}
	packed, err := aead.Open(nil, sealed[:aead.NonceSize()], sealed[aead.NonceSize():], nil)
	if err != nil {
		return spend, err
	}
	r, err := gzip.NewReader(bytes.NewReader(packed))
	if err != nil {
		return spend, err
	}
	r.Multistream(false) // zeros follow
	plain, err := io.ReadAll(io.LimitReader(r, 4<<20))
	if err != nil {
		return spend, err
	}
	return spend, json.Unmarshal(plain, &spend)
}

// sealedSpend is this machine's recent hours, sealed, and their digest. A very busy account's
// oldest hours are left out if they do not fit.
func sealedSpend(db *store.DB, provider, account string) (string, string, error) {
	id, err := MachineID()
	if err != nil {
		return "", "", err
	}
	now := store.Now().Unix() / 3600
	for weeks := int64(shareWeeks); weeks > 0; weeks-- {
		from := now - now%24 - weeks*7*24 // by the day, or the digest would change each hour
		rows, err := store.OwnSpend(db, provider, account, from)
		if err != nil {
			return "", "", err
		}
		spend := hourlySpend{Machine: id, From: from, Models: map[string][][2]int64{}}
		for _, s := range rows {
			spend.Models[s.Model] = append(spend.Models[s.Model], [2]int64{s.Hour - from, s.Cents})
		}
		text, err := seal(provider, account, spend)
		if err != nil {
			return "", "", err
		}
		if len(text) <= usageLimit {
			plain, err := json.Marshal(spend)
			return text, fmt.Sprintf("%x", sha256.Sum256(plain))[:16], err
		}
	}
	return "", "", errors.New("a week of hourly spend is too large to send")
}

// PeerCount is how many other machines the site knew on the active account, last time.
func PeerCount(db *store.DB, provider string) int {
	var count int
	var value, account string
	_ = db.QueryRow("SELECT value FROM meta WHERE key = ?", peersKey+provider).Scan(&value) // none yet is fine
	if n, _ := fmt.Sscan(value, &count, &account); n != 2 || account != AccountID(provider, usage.ActiveAccount(provider)) {
		return 0
	}
	return count
}

// addAccounts adds the accounts to a submission, and the spend where there is a peer to read
// it. It returns the digests to keep once the site has accepted.
func addAccounts(db *store.DB, body *py.Dict) (map[string]string, error) {
	accounts, spend, digests := &py.Dict{}, &py.Dict{}, map[string]string{}
	for _, provider := range []string{"claude", "codex"} {
		account := usage.ActiveAccount(provider)
		if account == "" {
			continue
		}
		id := AccountID(provider, account)
		accounts.Set(provider, id)
		if PeerCount(db, provider) == 0 {
			continue
		}
		text, digest, err := sealedSpend(db, provider, account)
		if err != nil {
			return nil, err
		}
		var sent string
		_ = db.QueryRow("SELECT value FROM meta WHERE key = ?", usageKey+provider).Scan(&sent)
		if digest = id + " " + digest; sent != digest {
			spend.Set(provider, text)
			digests[provider] = digest
		}
	}
	body.Set("accounts", accounts)
	if len(digests) > 0 {
		body.Set("usage", spend)
	}
	return digests, nil
}

// receivePeers keeps what the site's answer says of the other machines on each account.
func receivePeers(db *store.DB, answer py.Value, digests map[string]string) error {
	for provider, digest := range digests {
		if err := store.SetMeta(db, usageKey+provider, digest); err != nil {
			return err
		}
	}
	own, err := MachineID()
	if err != nil {
		return err
	}
	for _, provider := range []string{"claude", "codex"} {
		account := usage.ActiveAccount(provider)
		peers := answer.Get("peers").Get(provider)
		count, _ := peers.Get("count").Integer()
		if account == "" {
			continue
		}
		if err := store.SetMeta(db, peersKey+provider, fmt.Sprintf("%d %s", count, AccountID(provider, account))); err != nil {
			return err
		}
		seen := []string{own}
		for _, item := range peers.Get("usage").Items {
			spend, err := unseal(provider, account, item.Text())
			if err != nil || slices.Contains(seen, spend.Machine) {
				continue // not made by a machine on this account
			}
			seen = append(seen, spend.Machine)
			var rows []store.Spend
			for model, hours := range spend.Models {
				for _, h := range hours {
					if h[0] >= 0 && h[1] > 0 {
						rows = append(rows, store.Spend{Hour: spend.From + h[0], Model: model, Cents: h[1]})
					}
				}
			}
			if err := store.SavePeer(db, provider, account, spend.Machine, spend.From, rows); err != nil {
				return err
			}
		}
	}
	return nil
}
