package main

// The collector as a program, from the outside: what it prints, stores and sends.
//
// The files in testdata/ hold inputs and the exact answers to them. The answers are the Python client's, which this
// one replaced: both gave them on 2027-01-02, at commit 9be1366, the last with src/subbench. logs-00 to logs-15 are
// also within 1e-6 of ccusage 20. A difference here is a changed figure, so change an answer only on purpose.

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	gosync "sync"
	"syscall"
	"testing"
	"time"
)

var program string

func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "subbench")
	if err != nil {
		panic(err)
	}
	program = filepath.Join(dir, "subbench")
	build := exec.Command("go", "build", "-trimpath", "-ldflags=-s -w", "-o", program, ".")
	build.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := build.CombinedOutput(); err != nil {
		fmt.Fprintf(os.Stderr, "%s%v\n", out, err)
		os.Exit(1)
	}
	code := m.Run()
	os.RemoveAll(dir)
	os.Exit(code)
}

// ---------------------------------------------------------------- helpers

// unpack writes a case's home folder to dir and returns its other files.
func unpack(t *testing.T, path, dir string) map[string]string {
	t.Helper()
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	zipped, err := gzip.NewReader(file)
	if err != nil {
		t.Fatal(err)
	}
	files := map[string]string{}
	for archive := tar.NewReader(zipped); ; {
		head, err := archive.Next()
		if err == io.EOF {
			return files
		}
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(archive)
		if err != nil {
			t.Fatal(err)
		}
		inside, isHome := strings.CutPrefix(head.Name, "home/")
		switch {
		case head.Typeflag == tar.TypeDir:
		case isHome:
			write(t, filepath.Join(dir, inside), string(data))
		default:
			files[head.Name] = string(data)
		}
	}
}

func write(t *testing.T, path, text string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

// environment is this process's own, without what would reach the real machine's logins, logs or settings.
func environment(home string, extra ...string) []string {
	var env []string
	for _, pair := range os.Environ() {
		if !slices.ContainsFunc([]string{"SUBBENCH", "CLAUDE", "CODEX", "XDG", "ANTHROPIC", "HOME=", "TZ="}, func(s string) bool { return strings.HasPrefix(pair, s) }) {
			env = append(env, pair)
		}
	}
	return append(append(env, "HOME="+home, "CODEX_HOME="+home+"/.codex", "SUBBENCH_OFFLINE=1", "SUBBENCH_CCUSAGE=off"), extra...)
}

// runIt gives what the program printed, and whether it succeeded.
func runIt(t *testing.T, env []string, input string, args ...string) (stdout, stderr string, ok bool) {
	t.Helper()
	command := exec.Command(program, args...)
	var out, errs bytes.Buffer
	command.Env, command.Stdin, command.Stdout, command.Stderr = env, strings.NewReader(input), &out, &errs
	err := command.Run()
	if strings.Contains(errs.String(), "panic") {
		t.Fatal(errs.String())
	}
	return out.String(), errs.String(), err == nil
}

func output(t *testing.T, env []string, args ...string) string {
	t.Helper()
	out, errs, ok := runIt(t, env, "", args...)
	if !ok {
		t.Fatalf("subbench %s: %s", strings.Join(args, " "), errs)
	}
	return out
}

func same(t *testing.T, what, got, want string) {
	t.Helper()
	if got == want {
		return
	}
	at := 0
	for at < min(len(got), len(want)) && got[at] == want[at] {
		at++
	}
	near := func(s string) string { return s[max(0, min(at, len(s))-80):min(len(s), at+80)] }
	t.Fatalf("%s differs at byte %d\n got …%s…\nwant …%s…", what, at, near(got), near(want))
}

func contains(t *testing.T, text string, parts ...string) {
	t.Helper()
	for _, part := range parts {
		if !strings.Contains(text, part) {
			t.Fatalf("no %q in:\n%s", part, text)
		}
	}
}

func cases(t *testing.T, kind string) []string {
	paths, _ := filepath.Glob("testdata/" + kind + "-*.tar.gz")
	if len(paths) == 0 {
		t.Fatalf("no cases of %s", kind)
	}
	return paths
}

func open(t *testing.T, path string) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", path+"?_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

func exe(t *testing.T, db *sql.DB, query string, args ...any) {
	t.Helper()
	if _, err := db.Exec(query, args...); err != nil {
		t.Fatal(err)
	}
}

func value(t *testing.T, db *sql.DB, query string) string {
	t.Helper()
	var text string
	if err := db.QueryRow(query).Scan(&text); err != nil {
		t.Fatal(err)
	}
	return text
}

// What a pass stores, without the times.
var stored = [][2]string{
	{"imports", "id, provider, report, account_id, command, payload_sha256, raw_json"},
	{"usage_rows", "*"},
	{"usage_hourly", "provider, hour, model, account_id, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, reasoning_output_tokens, requests, cost_usd"},
	{"entitlement_snapshots", "id, provider, account_id, window, used_percent, resets_at, duration_minutes, source, plan, allowance_percent"},
	{"accounts", "account_id, alias, email, plan"},
	{"usage_adjustments", "provider, account_key, window, cost_usd, reason"},
	{"push_state", "endpoint, last_error, entitlement_cursor IS NULL"},
}

func tables(t *testing.T, path string) string {
	t.Helper()
	db := open(t, path)
	var out strings.Builder
	for _, table := range stored {
		rows, err := db.Query("SELECT " + table[1] + " FROM " + table[0])
		if err != nil {
			t.Fatal(err)
		}
		columns, _ := rows.Columns()
		var lines []string
		for rows.Next() {
			values, into := make([]any, len(columns)), make([]any, len(columns))
			for i := range values {
				into[i] = &values[i]
			}
			if err := rows.Scan(into...); err != nil {
				t.Fatal(err)
			}
			cells := make([]string, len(values))
			for i, v := range values {
				switch v := v.(type) {
				case nil:
					cells[i] = "NULL"
				case float64:
					cells[i] = fmt.Sprintf("%.12g", v)
				default:
					cells[i] = fmt.Sprint(v)
				}
			}
			lines = append(lines, strings.Join(cells, "|"))
		}
		rows.Close()
		slices.Sort(lines)
		out.WriteString("# " + table[0] + "\n")
		for _, line := range lines {
			out.WriteString(line + "\n")
		}
	}
	return out.String()
}

// servers are Anthropic, ChatGPT and a SubBench site, all on one local port.
type servers struct {
	gosync.Mutex
	url     string
	answers map[string]answer
	pushed  []map[string]any
	raw     []string
	logins  [][2]string
}

type answer struct {
	status int
	body   string
}

func serve(t *testing.T) *servers {
	s := &servers{answers: map[string]answer{
		"/claude": {200, `{"five_hour": {"utilization": 37.0, "resets_at": "2027-01-02T14:59:59.6+00:00"},
			"seven_day": {"utilization": 1.0, "resets_at": "2027-01-05T03:00:00.4+00:00"},
			"limits": [{"kind": "session"}, {"kind": "weekly_scoped", "percent": 12, "resets_at": null, "scope": {"model": {"display_name": "Fable 5"}}}],
			"weekly_scoped_shares": [{"limit_index": 1, "allowance_percent_of_weekly": 50}]}`},
		"/profile": {200, `{"organization": {"rate_limit_tier": "default_claude_max_5x"}, "account": {"uuid": "other"}}`},
		"/codex": {200, `{"plan_type": "plus", "rate_limit": {
			"primary_window": {"used_percent": 12, "limit_window_seconds": 18000, "reset_at": 1798800031},
			"secondary_window": {"used_percent": 4.5, "limit_window_seconds": 604800, "reset_at": 1799300000}}}`},
	}}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		s.Lock()
		defer s.Unlock()
		s.logins = append(s.logins, [2]string{r.URL.Path, r.Header.Get("Authorization")})
		reply, known := s.answers[r.URL.Path]
		if r.Method == http.MethodPost {
			var sent map[string]any
			json.Unmarshal(body, &sent)
			s.pushed, s.raw = append(s.pushed, sent), append(s.raw, string(body))
			if !known {
				reply = answer{200, "{}"}
			}
		} else if !known {
			reply = answer{404, "{}"}
		}
		if reply.status == 302 {
			w.Header().Set("Location", reply.body)
		}
		w.WriteHeader(reply.status)
		io.WriteString(w, reply.body)
	}))
	t.Cleanup(server.Close)
	s.url = server.URL
	return s
}

func (s *servers) set(path string, status int, body string) {
	s.Lock()
	defer s.Unlock()
	s.answers[path] = answer{status, body}
}

func (s *servers) meters() []string {
	return []string{"CLAUDE_USAGE_URL=" + s.url + "/claude", "CLAUDE_PROFILE_URL=" + s.url + "/profile", "SUBBENCH_CODEX_USAGE_URL=" + s.url + "/codex"}
}

func (s *servers) push() []string {
	return []string{"SUBBENCH_PUSH_URL=" + s.url + "/ingest", "SUBBENCH_PUSH_TOKEN=push-token"}
}

func login(t *testing.T, home, account string) {
	t.Helper()
	later := time.Now().Add(25 * time.Hour)
	write(t, home+"/.claude/.credentials.json", fmt.Sprintf(`{"claudeAiOauth": {"accessToken": "claude-token", "expiresAt": %d, "subscriptionType": "max"}}`, later.UnixMilli()))
	write(t, home+"/.claude.json", fmt.Sprintf(`{"oauthAccount": {"accountUuid": %q}}`, account))
	claims := base64.RawURLEncoding.EncodeToString([]byte(fmt.Sprintf(`{"exp": %d}`, later.Unix())))
	write(t, home+"/.codex/auth.json", fmt.Sprintf(`{"tokens": {"access_token": "x.%s.y", "account_id": "codex-account"}}`, claims))
	write(t, home+"/.codex/accounts/registry.json", `{"accounts": [{"chatgpt_account_id": "codex-account", "alias": "work", "email": "someone@example.com", "plan": "plus"}]}`)
}

// printed is what a pass said, without the time at the start of each line.
func printed(text string) string {
	lines := strings.Split(strings.TrimRight(text, "\n"), "\n")
	for i, line := range lines {
		_, lines[i], _ = strings.Cut(line, " ")
	}
	return strings.Join(lines, "\n")
}

// ---------------------------------------------------------------- the recorded answers

func TestLogs(t *testing.T) {
	for _, path := range cases(t, "logs") {
		t.Run(filepath.Base(path), func(t *testing.T) {
			t.Parallel()
			home := t.TempDir()
			files := unpack(t, path, home)
			for _, provider := range []string{"claude", "codex"} {
				same(t, provider, output(t, environment(home, "TZ="+files["tz"]), "_usage", provider), files[provider])
			}
		})
	}
}

func TestReports(t *testing.T) {
	for _, path := range cases(t, "reports") {
		t.Run(filepath.Base(path), func(t *testing.T) {
			t.Parallel()
			home := t.TempDir()
			files := unpack(t, path, home)
			database := home + "/go.db"
			write(t, database, files["start.db"])
			var late [][]any
			if err := json.Unmarshal([]byte(files["late.json"]), &late); err != nil {
				t.Fatal(err)
			}
			var moments []string
			for name := range files {
				if strings.HasPrefix(name, "2026") {
					moments = append(moments, name)
				}
			}
			slices.Sort(moments)
			if len(moments) != 3 {
				t.Fatal(moments)
			}
			for round, at := range moments {
				same(t, at, output(t, environment(home, "TZ="+files["tz"]), "--database", database, "_reports", at), files[at])
				if round > 0 {
					continue
				}
				// The last days arrive now, so the next round finds saved estimates and new readings.
				db := open(t, database)
				tx, err := db.Begin()
				if err != nil {
					t.Fatal(err)
				}
				for _, row := range late {
					if _, err := tx.Exec("INSERT OR IGNORE INTO entitlement_snapshots VALUES (?"+strings.Repeat(",?", len(row)-1)+")", row...); err != nil {
						t.Fatal(err)
					}
				}
				if err := tx.Commit(); err != nil {
					t.Fatal(err)
				}
				db.Close()
			}
		})
	}
}

func TestAPassStoresAndSends(t *testing.T) {
	for _, path := range cases(t, "pass") {
		t.Run(filepath.Base(path), func(t *testing.T) {
			t.Parallel()
			home, site := t.TempDir(), serve(t)
			files := unpack(t, path, home)
			login(t, home, "claude-account")
			env := environment(home, slices.Concat([]string{"TZ=Australia/Sydney"}, site.meters(), site.push())...)
			for round := range 3 {
				if round == 2 { // half the logs are deleted, as Claude Code does after a month: the hours keep their totals
					var logs []string
					filepath.WalkDir(home+"/.claude", func(path string, _ os.DirEntry, _ error) error {
						if strings.HasSuffix(path, ".jsonl") {
							logs = append(logs, path)
						}
						return nil
					})
					for i := 0; i < len(logs); i += 2 {
						os.Remove(logs[i])
					}
				}
				same(t, "printed", printed(output(t, env, "--database", home+"/go.db", "watch", "--once")), files[fmt.Sprintf("printed-%d", round)])
				port := regexp.MustCompile(`http://127\.0\.0\.1:\d+`)
				same(t, "stored", port.ReplaceAllString(tables(t, home+"/go.db"), "SITE"), port.ReplaceAllString(files[fmt.Sprintf("tables-%d", round)], "SITE"))
			}
			sent := site.pushed[0]
			for kind, packed := range sent["report_gz"].(map[string]any) {
				data, err := base64.StdEncoding.DecodeString(packed.(string))
				if err != nil {
					t.Fatal(err)
				}
				zipped, err := gzip.NewReader(bytes.NewReader(data))
				if err != nil {
					t.Fatal(err)
				}
				text, _ := io.ReadAll(zipped)
				if !json.Valid(text) {
					t.Fatalf("%s is not JSON", kind)
				}
				site.raw = append(site.raw, string(text))
			}
			for _, name := range []string{"claude-account", "codex-account", "someone@example.com"} {
				if strings.Contains(strings.Join(site.raw, "\n"), name) {
					t.Fatalf("%s was sent", name)
				}
			}
			// Each login went to its own server and nowhere else.
			for _, seen := range site.logins {
				want := map[string]string{"/claude": "Bearer claude-token", "/profile": "Bearer claude-token", "/codex": "Bearer x", "/ingest": "Bearer push-token"}[seen[0]]
				if got, _, _ := strings.Cut(seen[1], "."); got != want || want == "" {
					t.Fatalf("%s got %s", seen[0], seen[1])
				}
			}
		})
	}
}

func TestEveryShapeOfMeterAnswer(t *testing.T) {
	for _, path := range cases(t, "meters") {
		t.Run(filepath.Base(path), func(t *testing.T) {
			t.Parallel()
			home, site := t.TempDir(), serve(t)
			files := unpack(t, path, home)
			login(t, home, "claude-account")
			for _, name := range []string{"claude", "codex"} {
				status, body, _ := strings.Cut(files[name], " ")
				code, _ := strconv.Atoi(status)
				site.set("/"+name, code, body)
			}
			site.set("/profile", 500, "{}")
			runIt(t, environment(home, append(site.meters(), "PATH=/usr/bin:/bin", "SUBBENCH_SHARE=off")...), "", "--database", home+"/go.db", "watch", "--once")
			same(t, "stored", tables(t, home+"/go.db"), files["tables"])
		})
	}
}

func TestReportsReadThroughCcusage(t *testing.T) {
	for _, path := range cases(t, "ccusage") {
		t.Run(filepath.Base(path), func(t *testing.T) {
			t.Parallel()
			home := t.TempDir()
			files := unpack(t, path, home)
			write(t, home+"/bin/npx", "#!/bin/sh\ncat <<'END'\n"+files["report"]+"\nEND\n")
			os.Chmod(home+"/bin/npx", 0o755)
			runIt(t, environment(home, "PATH="+home+"/bin:"+os.Getenv("PATH"), "SUBBENCH_SHARE=off"), "", "--database", home+"/go.db", "watch", "--once", "--runner", "npx")
			same(t, "stored", tables(t, home+"/go.db"), files["tables"])
		})
	}
}

// ---------------------------------------------------------------- the meters

func TestARateLimitedMeterFallsBackToTheOneClaudeCodeCached(t *testing.T) {
	t.Parallel()
	home, site := t.TempDir(), serve(t)
	login(t, home, "u")
	site.set("/claude", 429, `{"error": "slow down"}`)
	write(t, home+"/.claude.json", fmt.Sprintf(`{"oauthAccount": {"accountUuid": "u", "organizationRateLimitTier": "default_claude_ai"},
		"cachedUsageUtilization": {"fetchedAtMs": %d, "accountUuid": "u", "utilization": {"seven_day": {"utilization": 41, "resets_at": "2027-01-05T03:00:00Z"}}}}`, time.Now().UnixMilli()-60_000))
	contains(t, output(t, environment(home, append(site.meters(), "SUBBENCH_SHARE=off")...), "--database", home+"/go.db", "watch", "--once", "--provider", "claude"),
		"from Claude Code's cached meter")
}

func TestALoginNeverFollowsARedirectToAnotherHost(t *testing.T) {
	t.Parallel()
	home, site := t.TempDir(), serve(t)
	login(t, home, "claude-account")
	site.set("/claude", 302, strings.Replace(site.url, "127.0.0.1", "localhost", 1)+"/stolen")
	output(t, environment(home, append(site.meters(), "SUBBENCH_SHARE=off")...), "--database", home+"/go.db", "watch", "--once", "--provider", "claude")
	if len(site.logins) != 1 || site.logins[0][0] != "/claude" {
		t.Fatal(site.logins)
	}
}

// ---------------------------------------------------------------- the service

func TestTheServiceCollectsAfterAChangeAndStaysUnderTenMegabytes(t *testing.T) {
	if _, err := os.Stat("/proc/self/status"); err != nil {
		t.Skip("reads /proc")
	}
	home, site := t.TempDir(), serve(t)
	login(t, home, "claude-account")
	log, database := home+"/.claude/projects/p/s.jsonl", home+"/go.db"
	lines := ""
	reply := func(n int) {
		lines += fmt.Sprintf(`{"type":"assistant","timestamp":"2026-11-02T14:%02d:00Z","requestId":"r%d","sessionId":"s","version":"2.0.0","message":{"id":"msg_%d","model":"claude-sonnet-4-5","usage":{"input_tokens":100,"output_tokens":10}}}`+"\n", n, n, n)
		write(t, log, lines)
	}
	reply(1)
	command := exec.Command(program, "--database", database, "watch", "--provider", "claude", "--interval", "0.1", "--debounce", "0")
	var out bytes.Buffer
	command.Env, command.Stdout, command.Stderr = environment(home, append(site.meters(), "SUBBENCH_SHARE=off")...), &out, &out
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	defer command.Process.Kill()
	wait := func(want int) {
		t.Helper()
		var found sql.NullInt64
		for deadline := time.Now().Add(30 * time.Second); time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
			if _, err := os.Stat(database); err != nil {
				continue
			}
			db := open(t, database)
			db.QueryRow("SELECT SUM(input_tokens) FROM usage_hourly").Scan(&found)
			db.Close()
			if int(found.Int64) == want {
				return
			}
		}
		t.Fatalf("%d tokens, not %d", found.Int64, want)
	}
	wait(100)
	for n := 2; n <= 3; n++ {
		reply(n)
		wait(100 * n)
	}
	time.Sleep(time.Second)
	status, _ := os.ReadFile(fmt.Sprintf("/proc/%d/status", command.Process.Pid))
	if kb, _ := strconv.Atoi(regexp.MustCompile(`VmRSS:\s+(\d+)`).FindStringSubmatch(string(status))[1]); kb >= 10*1024 {
		t.Errorf("%d kB resident", kb)
	}
	command.Process.Signal(syscall.SIGTERM)
	if err := command.Wait(); err != nil {
		t.Fatalf("%v\n%s", err, out.String())
	}
	// The meter's spacing outlived the worker that read it.
	contains(t, out.String(), "entitlement 3 window(s)", "Claude meter next read in")
	reads := 0
	for _, seen := range site.logins {
		if seen[0] == "/claude" {
			reads++
		}
	}
	if reads != 1 {
		t.Fatalf("the meter was read %d times", reads)
	}
}

// ---------------------------------------------------------------- a new machine

func TestDoctorOnANewMachine(t *testing.T) {
	t.Parallel()
	home, site := t.TempDir(), serve(t)
	env := environment(home)
	text, _, ok := runIt(t, env, "", "doctor")
	if ok {
		t.Fatal("ready without a login")
	}
	contains(t, text, "no usable login")
	login(t, home, "claude-account")
	contains(t, output(t, append(env, "SUBBENCH_SHARE=off"), "doctor"), "claude login   signed in", "sharing        off")
	// The token is asked for, and does not appear in what is printed.
	for _, pair := range [][2]string{{"SUBBENCH_PUSH_URL", site.url + "/ingest"}, {"SUBBENCH_PUSH_TOKEN", "push-token"}} {
		out, errs, ok := runIt(t, env, pair[1]+"\n", "config", "set", pair[0])
		if !ok || strings.Contains(out+errs, "push-token") {
			t.Fatal(out, errs)
		}
	}
	env = append(env, site.meters()...)
	output(t, env, "watch", "--once")
	contains(t, output(t, env, "doctor"), "last sent to 127.0.0.1")
	if len(site.pushed) == 0 {
		t.Fatal("nothing was sent")
	}
	site.set("/ingest", 401, "{}")
	output(t, env, "watch", "--once")
	if text, _, ok = runIt(t, env, "", "doctor"); ok {
		t.Fatal("ready although the site refuses it")
	}
	contains(t, text, "HTTP 401")
}

func TestStatusSaysWhatPlansAreWorthAndThatCollectionRuns(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	env, database := environment(home, "SUBBENCH_SHARE=off"), home+"/status.db"
	contains(t, output(t, env, "--database", database, "status"), "Nothing measured yet")
	exe(t, open(t, database), "INSERT OR REPLACE INTO reports (kind, generated_at, payload) VALUES ('value', ?, ?)", time.Now().UTC().Add(-5*time.Minute).Format("2006-01-02T15:04:05+00:00"),
		`{"products": [{"product": "Claude Max 5X", "window": "weekly", "estimate_usd": 2856.4, "lower_usd": 2700.0, "upper_usd": 3000.0}],
		"products_likely": [{"product": "Claude Max 5X", "window": "five_hour", "estimate_usd": 2856.4, "lower_usd": 31.5, "upper_usd": 40}],
		"products_open": [{"product": "Claude Max 5X", "window": "weekly", "estimate_usd": 2397, "lower_usd": 2700.0, "upper_usd": 3000.0, "covered_quota_percent": 17.2}]}`)
	text := output(t, env, "--database", database, "status")
	if !regexp.MustCompile(`Claude Max 5X +\$2,856 +\$31\.50–\$40\.00 +\$2,397 \(17% measured\)`).MatchString(text) {
		t.Fatal(text)
	}
	contains(t, text, "computed 5 min ago", "sharing    off")
}

func TestAnUnknownCommandSaysSo(t *testing.T) {
	t.Parallel()
	_, errs, ok := runIt(t, environment(t.TempDir()), "", "values")
	if ok {
		t.Fatal("it succeeded")
	}
	contains(t, errs, `unknown command "values"`)
}

// ---------------------------------------------------------------- sharing

func TestAMachineSharesWeeklyDollarsAndNothingElse(t *testing.T) {
	t.Parallel()
	home, site := t.TempDir(), serve(t)
	files := unpack(t, "testdata/reports-1.tar.gz", home)
	database := home + "/go.db"
	write(t, database, files["start.db"])
	db := open(t, database)
	// The recorded weeks, moved by whole days to end yesterday.
	first := time.Date(2026, 8, 3, 0, 0, 0, 0, time.UTC)
	days := fmt.Sprintf("%+d days", int(time.Since(first).Hours()/24)-16)
	moved := func(column string) string {
		return fmt.Sprintf("%[1]s = strftime('%%Y-%%m-%%dT%%H:%%M:%%S+00:00', %[1]s, '%[2]s')", column, days)
	}
	exe(t, db, "UPDATE entitlement_snapshots SET "+moved("observed_at")+", "+moved("resets_at"))
	exe(t, db, "UPDATE imports SET "+moved("imported_at")+", "+moved("last_seen_at"))
	exe(t, db, "UPDATE usage_rows SET period_start = date(period_start, '"+days+"')")
	login(t, home, "claude-account")
	env := environment(home, append(site.meters(), "SUBBENCH_SITE="+site.url)...)
	once := func() string { t.Helper(); return output(t, env, "--database", database, "watch", "--once") }
	sends := func(want int, why string) {
		t.Helper()
		if len(site.pushed) != want {
			t.Fatalf("%d sends, not %d: %s", len(site.pushed), want, why)
		}
	}
	keys := func(row any) string {
		var names []string
		for name := range row.(map[string]any) {
			names = append(names, name)
		}
		slices.Sort(names)
		return strings.Join(names, " ")
	}

	contains(t, once(), "weekly figure(s)")
	sends(1, "the first pass")
	sent := site.pushed[0]
	estimates, models := sent["estimates"].([]any), sent["models"].([]any)
	if keys(sent) != "accounts estimates models schema_version" || len(estimates) == 0 || len(models) == 0 {
		t.Fatal(site.raw[0])
	}
	for _, row := range models {
		total := 0.0
		for _, share := range row.(map[string]any)["share"].(map[string]any) {
			total += share.(float64)
		}
		if keys(row) != "provider share week" || total < 98 || total > 102 {
			t.Fatal(row)
		}
	}
	for _, row := range estimates {
		if keys(row) != "estimate_usd plan provider week window windows" {
			t.Fatal(row)
		}
	}
	accounts := sent["accounts"].(map[string]any)
	if keys(accounts) != "claude codex" || !regexp.MustCompile("^[0-9a-f]{32}$").MatchString(accounts["claude"].(string)) {
		t.Fatal(accounts)
	}
	for _, name := range []string{`"a-1"`, "claude-account", "codex-account", "example.com"} {
		if strings.Contains(site.raw[0], name) {
			t.Fatalf("%s was sent", name)
		}
	}
	contains(t, output(t, env, "--database", database, "share"), site.raw[0])
	if node, err := exec.LookPath("node"); err == nil { // every row is one the site takes
		community, _ := filepath.Abs("../worker/community.js")
		script := fmt.Sprintf("import {usable, usableMix} from %q; const s = %s; console.log(usable(s, Date.now()).length, usableMix(s, Date.now()).length)", community, site.raw[0])
		out, err := exec.Command(node, "--input-type=module", "-e", script).CombinedOutput()
		if err != nil || strings.TrimSpace(string(out)) != fmt.Sprint(len(estimates), " ", len(models)) {
			t.Fatalf("the site takes %s of %d and %d: %v", out, len(estimates), len(models), err)
		}
	}
	key := home + "/.config/subbench/machine.key"
	if info, err := os.Stat(key); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatal(info, err)
	}
	secret, _ := os.ReadFile(key)
	if last := site.logins[len(site.logins)-1]; last != [2]string{"/submit", "Bearer " + strings.TrimSpace(string(secret))} {
		t.Fatal(last)
	}

	once()
	sends(1, "nothing changed")
	output(t, env, "share", "off")
	if off := site.pushed[len(site.pushed)-1]; len(off["estimates"].([]any)) != 0 || keys(off) != "estimates schema_version" {
		t.Fatal(off)
	}
	once()
	sends(2, "off, and the figures are gone from the site")
	contains(t, output(t, env, "privacy"), "Sharing is off")
	output(t, env, "--database", database, "share", "on")
	// Out of its daily limit: the collector waits, and says until when.
	site.set("/submit", 429, "full")
	contains(t, once(), "share failed: HTTP Error 429; waiting until")
	once()
	sends(3, "it waits")
	text, _, _ := runIt(t, env, "", "--database", database, "doctor")
	contains(t, text, "waiting until")
	next := func() time.Time {
		t.Helper()
		moment, _, _ := strings.Cut(value(t, db, "SELECT value FROM meta WHERE key = 'share.next'"), " ")
		at, err := time.Parse(time.RFC3339, moment)
		if err != nil {
			t.Fatal(err)
		}
		return at
	}
	if gap := next().Sub(time.Now().UTC().Truncate(24 * time.Hour).Add(24 * time.Hour)); gap < -2*time.Second || gap > time.Hour {
		t.Fatalf("the limits start again at 00:00 UTC, and it waits %s longer", gap)
	}
	exe(t, db, "UPDATE meta SET value = '2026-01-01T00:00:00Z HTTP 503' WHERE key = 'share.next'")
	// When it accepts, the site says when it wants the next one, and is not asked before.
	site.set("/submit", 200, `{"accepted": 1, "next_after": 3600}`)
	contains(t, once(), "weekly figure(s)")
	if gap := time.Until(next()); gap <= 3500*time.Second || gap > 3600*time.Second {
		t.Fatal(gap)
	}
	exe(t, db, "UPDATE meta SET value = '2026-01-01 changed' WHERE key = 'share.sent'")
	once()
	sends(4, "not before the time the site gave")
}

func TestMachinesOnOneAccountSwapSpendTheSiteCannotRead(t *testing.T) {
	t.Parallel()
	root, site := t.TempDir(), serve(t)
	env, path := map[string][]string{}, map[string]string{}
	for name, account := range map[string]string{"a": "claude-account", "b": "claude-account", "c": "stranger"} {
		home := root + "/" + name
		login(t, home, account)
		env[name], path[name] = environment(home, append(site.meters(), "SUBBENCH_SITE="+site.url)...), home+"/go.db"
		output(t, env[name], "--database", path[name], "status") // makes the tables
	}
	hour := time.Now().UTC().Truncate(time.Hour).Add(-5 * time.Hour)
	for i, usd := range []float64{1.5, 2.25} {
		exe(t, open(t, path["b"]), "INSERT INTO usage_hourly VALUES ('claude', ?, 'claude-opus-5-6', 'claude-account', 1, 0, 0, 1, 0, 1, ?, '')",
			hour.Add(time.Duration(i)*time.Hour).Format("2006-01-02T15:04:05+00:00"), usd)
	}
	once := func(name string, usage ...string) map[string]any {
		t.Helper()
		list, _ := json.Marshal(append([]string{}, usage...))
		site.set("/submit", 200, fmt.Sprintf(`{"accepted": 0, "next_after": 3600, "peers": {"claude": {"count": 1, "usage": %s}}}`, list))
		output(t, env[name], "--database", path[name], "watch", "--once")
		return site.pushed[len(site.pushed)-1]
	}
	claude := func(sent map[string]any) any { return sent["accounts"].(map[string]any)["claude"] }
	peers := func(name string) string {
		t.Helper()
		return value(t, open(t, path[name]), "SELECT coalesce(group_concat(account_id || ' ' || hour || ' ' || model || ' ' || cents, ', '), '') FROM (SELECT * FROM peer_usage ORDER BY hour)")
	}

	if _, has := once("b")["usage"]; has {
		t.Fatal("nobody to read it yet")
	}
	sent := once("b")
	sealed := sent["usage"].(map[string]any)["claude"].(string)
	data, err := base64.StdEncoding.DecodeString(sealed)
	if err != nil || len(data) != 12+4096+16 {
		t.Fatalf("%d bytes, and the size must say nothing: %v", len(data), err)
	}
	if bytes.Contains(data, []byte("opus")) || strings.Contains(site.raw[len(site.raw)-1], "opus") {
		t.Fatal("a model's name can be read")
	}
	contains(t, output(t, env["b"], "--database", path["b"], "share"), "for the 1 other machine(s) on this claude account")
	if own := once("a", sealed, "anVuaw==", sealed); claude(own) != claude(sent) {
		t.Fatal("one account, two hashes")
	}
	first := hour.Unix() / 3600
	same(t, "peers", peers("a"), fmt.Sprintf("claude-account %d claude-opus-5-6 150, claude-account %d claude-opus-5-6 225", first, first+1))
	text, _, _ := runIt(t, env["a"], "", "--database", path["a"], "doctor")
	contains(t, text, "1 other machine")
	if claude(once("c", sealed)) == claude(sent) || peers("c") != "" {
		t.Fatal("another account can open it")
	}
}

func TestAnOwnerNeedsNoToken(t *testing.T) {
	t.Parallel()
	home, site := t.TempDir(), serve(t)
	login(t, home, "claude-account")
	env := environment(home, append(site.meters(), "SUBBENCH_SITE="+site.url, site.push()[0])...)
	contains(t, output(t, env, "watch", "--once"), "push: pushed")
	key, _ := os.ReadFile(home + "/.config/subbench/machine.key")
	if !slices.Contains(site.logins, [2]string{"/ingest", "Bearer " + strings.TrimSpace(string(key))}) {
		t.Fatal(site.logins)
	}
}
