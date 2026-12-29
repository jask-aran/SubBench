// Package collect takes the quota readings, runs collection passes and sends the results. It
// is a port of subbench/net.py, endpoints.py, entitlement.py, push.py, privacy.py, config.py
// and watcher.py.
package collect

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jask-aran/SubBench/client/py"
	"github.com/jask-aran/SubBench/client/usage"
)

const (
	Version = "0.7.0"
	// Cloudflare refuses a default client name, so the push names itself in full.
	pushAgent = "subbench/" + Version + " (+https://github.com/jask-aran/SubBench)"
)

// Hosts is every host SubBench may reach, with what it sends there, beside your push endpoint.
var Hosts = [][2]string{
	{"api.anthropic.com", "your Claude login, to read the Claude quota meter and plan"},
	{"chatgpt.com", "your Codex login, to read the Codex quota meter and plan"},
	{"raw.githubusercontent.com", "nothing: downloads the public API price table"},
	{"subbench.jask-aran.com", "what each plan delivered here per week, in dollars, the share of each model, and a hash of the account id; `subbench share` prints it and `subbench share off` stops it"},
}

var credentialHost = map[string]string{"claude": "api.anthropic.com", "codex": "chatgpt.com"}

func PushHost() string {
	parsed, err := url.Parse(os.Getenv("SUBBENCH_PUSH_URL"))
	if err != nil {
		return ""
	}
	return parsed.Hostname()
}

// DefaultDatabase is where the database lives unless --database names another.
func DefaultDatabase() string {
	if path := os.Getenv("SUBBENCH_DATABASE"); path != "" {
		return usage.Expand(path)
	}
	return filepath.Join(usage.Home(), ".local", "share", "subbench", "subbench.sqlite3")
}

func EgressLog() string {
	if path := os.Getenv("SUBBENCH_EGRESS_LOG"); path != "" {
		return usage.Expand(path)
	}
	return filepath.Join(filepath.Dir(DefaultDatabase()), "egress.jsonl")
}

func record(entry *py.Dict) {
	path := EgressLog()
	if os.MkdirAll(filepath.Dir(path), 0o755) != nil {
		return
	}
	if file, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644); err == nil {
		_, _ = file.Write(append(py.Dumps(entry, py.Style{SortKeys: true}), '\n'))
		file.Close()
	}
}

// StatusError is an answer other than success.
type StatusError struct {
	Code  int
	Body  string
	After time.Duration // how long the server asks to wait, or 0
}

func (e *StatusError) Error() string { return fmt.Sprintf("HTTP Error %d", e.Code) }

type call struct {
	url, purpose, method, credential string
	headers                          map[string]string
	body                             []byte
	timeout                          time.Duration
}

func local(host string) bool { return host == "localhost" || host == "127.0.0.1" }

// request makes one request, or refuses it, and records it. It is the client's only way out:
// only named hosts are reachable, a login goes only to the host it belongs to, and a redirect
// to another host is not followed.
func request(c call) ([]byte, error) {
	target, err := url.Parse(c.url)
	if err != nil {
		return nil, err
	}
	host := target.Hostname()
	if target.Scheme != "https" && !local(host) {
		return nil, fmt.Errorf("refusing a non-HTTPS request to %s", host)
	}
	known := host == PushHost() || c.credential == "push" ||
		slices.ContainsFunc(Hosts, func(h [2]string) bool { return h[0] == host })
	if !known && !local(host) {
		return nil, fmt.Errorf("refusing a request to %s: not a host SubBench uses", host)
	}
	if c.credential != "" && c.credential != "push" && credentialHost[c.credential] != host && !local(host) {
		return nil, fmt.Errorf("refusing to send the %s login to %s", c.credential, host)
	}
	if c.method == "" {
		c.method = "GET"
	}
	if c.timeout == 0 {
		c.timeout = 20 * time.Second
	}
	entry := py.D("at", time.Now().UTC().Format("2006-01-02T15:04:05+00:00"), "method", c.method, "host", host,
		"path", target.Path, "purpose", c.purpose, "sent_bytes", len(c.body))
	defer func() { record(entry) }()
	fail := func(err error) ([]byte, error) {
		entry.Set("status", nil)
		entry.Set("error", strings.TrimPrefix(fmt.Sprintf("%T", err), "*"))
		return nil, err
	}
	prepared, err := http.NewRequest(c.method, c.url, bytes.NewReader(c.body))
	if err != nil {
		return fail(err)
	}
	prepared.Header.Set("User-Agent", "subbench/"+Version)
	for name, value := range c.headers {
		prepared.Header.Set(name, value)
	}
	client := http.Client{
		Timeout: c.timeout,
		// No connection outlives its request: the process is about to end.
		Transport: &http.Transport{Proxy: http.ProxyFromEnvironment, DisableKeepAlives: true, DisableCompression: true},
		CheckRedirect: func(next *http.Request, via []*http.Request) error {
			if next.URL.Scheme != target.Scheme || next.URL.Host != target.Host || len(via) > 5 {
				return http.ErrUseLastResponse
			}
			return nil
		},
	}
	response, err := client.Do(prepared)
	if err != nil {
		var wrapped *url.Error
		if errors.As(err, &wrapped) {
			err = wrapped.Err
		}
		return fail(err)
	}
	defer response.Body.Close()
	entry.Set("status", response.StatusCode)
	data, err := io.ReadAll(response.Body)
	if response.StatusCode < 200 || response.StatusCode > 299 {
		seconds, _ := strconv.Atoi(response.Header.Get("Retry-After")) // 0 without one
		return nil, &StatusError{response.StatusCode, string(data), time.Duration(seconds) * time.Second}
	}
	if err != nil {
		return fail(err)
	}
	entry.Set("received_bytes", len(data))
	return data, nil
}

// FetchPrices downloads the public price table.
func FetchPrices(address string) ([]byte, error) {
	return request(call{url: address, purpose: "price table", headers: map[string]string{"User-Agent": "subbench"}, timeout: 15 * time.Second})
}
