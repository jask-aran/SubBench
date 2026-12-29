package usage

import (
	"bufio"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// Home is Path.home().
func Home() string {
	if home := os.Getenv("HOME"); home != "" {
		return home
	}
	home, _ := os.UserHomeDir()
	return home
}

// Expand is Path(text).expanduser().
func Expand(path string) string {
	if path == "~" || strings.HasPrefix(path, "~/") {
		path = Home() + path[1:]
	}
	return filepath.Clean(path)
}

func isDir(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

func isFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}

func add(list []string, item string) []string {
	if slices.Contains(list, item) {
		return list
	}
	return append(list, item)
}

// walk calls visit for every file under dir whose name passes. Linked directories are not
// entered, as os.walk does not enter them.
func walk(dir string, pass func(name string) bool, visit func(path string)) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		path := dir + "/" + entry.Name()
		if entry.IsDir() {
			walk(path, pass, visit)
		} else if pass(entry.Name()) && (entry.Type().IsRegular() || isFile(path)) {
			visit(path)
		}
	}
}

// ---------------------------------------------------------------- Claude Code

func claudeRoots() []string {
	var bases []string
	if configured := os.Getenv("CLAUDE_CONFIG_DIR"); strings.TrimSpace(configured) != "" {
		for _, part := range strings.Split(configured, ",") {
			if part = strings.TrimSpace(part); part == "" {
				continue
			}
			path := Expand(part)
			if filepath.Base(path) == "projects" && isDir(path) {
				path = filepath.Dir(path)
			}
			bases = add(bases, path)
		}
	} else {
		config := filepath.Join(Home(), ".config")
		if xdg := os.Getenv("XDG_CONFIG_HOME"); xdg != "" {
			config = Expand(xdg)
		}
		bases = add([]string{filepath.Join(config, "claude")}, filepath.Join(Home(), ".claude"))
	}
	roots := make([]string, len(bases))
	for i, base := range bases {
		roots[i] = filepath.Join(base, "projects")
	}
	return roots
}

func claudeLogs() []string {
	var files []string
	for _, root := range claudeRoots() {
		walk(root, func(name string) bool { return strings.HasSuffix(name, ".jsonl") },
			func(path string) { files = append(files, path) })
	}
	slices.Sort(files)
	return slices.Compact(files)
}

// ---------------------------------------------------------------- Codex

// CodexHomes are the homes $CODEX_HOME names, else ~/.codex.
func CodexHomes() []string {
	configured, set := os.LookupEnv("CODEX_HOME")
	if !set {
		return []string{filepath.Join(Home(), ".codex")}
	}
	var homes []string
	for _, part := range strings.Split(configured, ",") {
		if part = strings.TrimSpace(part); part != "" {
			homes = append(homes, Expand(part))
		}
	}
	return homes
}

// CodexHome is the home the active login lives in: the first.
func CodexHome() string {
	configured, set := os.LookupEnv("CODEX_HOME")
	if !set {
		return filepath.Join(Home(), ".codex")
	}
	return Expand(strings.TrimSpace(strings.Split(configured, ",")[0]))
}

func AuthFile() string     { return filepath.Join(CodexHome(), "auth.json") }
func RegistryFile() string { return filepath.Join(CodexHome(), "accounts", "registry.json") }

func plainPath(path string) string { return strings.TrimSuffix(path, ".zst") }

func isRollout(name string) bool {
	return strings.HasSuffix(name, ".jsonl") || strings.HasSuffix(name, ".jsonl.zst")
}

// codexLogs is every rollout to read, in ccusage's order and precedence.
func codexLogs() []string {
	type source struct{ dir, scope string }
	var sources []source
	seenDirs := map[string]bool{}
	for _, home := range CodexHomes() {
		found := false
		for _, name := range []string{"sessions", "archived_sessions"} {
			if path := filepath.Join(home, name); isDir(path) {
				if !seenDirs[path] {
					seenDirs[path] = true
					sources = append(sources, source{path, home})
				}
				found = true
			}
		}
		if !found && !seenDirs[home] {
			seenDirs[home] = true
			sources = append(sources, source{home, home})
		}
	}
	var out []string
	seen := map[[2]string]bool{}
	for _, s := range sources {
		var files []string
		walk(s.dir, isRollout, func(path string) { files = append(files, path) })
		slices.Sort(files) // x.jsonl sorts before x.jsonl.zst, so the plain copy wins
		for _, path := range files {
			key := [2]string{s.scope, plainPath(strings.TrimPrefix(path, s.dir))}
			if !seen[key] {
				seen[key] = true
				out = append(out, path)
			}
		}
	}
	return out
}

// ---------------------------------------------------------------- OpenCode

func openCodeDir() string {
	if base := os.Getenv("XDG_DATA_HOME"); base != "" {
		return filepath.Join(Expand(base), "opencode")
	}
	return filepath.Join(Home(), ".local", "share", "opencode")
}

func openCodeDB() string { return filepath.Join(openCodeDir(), "opencode.db") }

// Roots names where a provider's usage is read from.
func Roots(provider string) []string {
	if provider == "claude" {
		return claudeRoots()
	}
	var roots []string
	for _, home := range CodexHomes() {
		roots = append(roots, filepath.Join(home, "sessions"), filepath.Join(home, "archived_sessions"))
	}
	return append(roots, openCodeDir())
}

// Discover lists the files whose change means new usage.
func Discover(provider string) []string {
	if provider == "claude" {
		return claudeLogs()
	}
	files := codexLogs()
	for _, path := range []string{openCodeDB(), openCodeDB() + "-wal"} {
		if isFile(path) {
			files = append(files, path)
		}
	}
	return files
}

// ---------------------------------------------------------------- lines

// eachLine calls visit with each complete line between two offsets and the offset after it.
// One line is in memory at a time, because a session log can reach a gigabyte. The agent may
// be part-way through the last line, so one without its newline waits for the next pass.
func eachLine(path string, start, end int64, visit func(line []byte, after int64) bool) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	if _, err := file.Seek(start, io.SeekStart); err != nil {
		return err
	}
	return readLines(file, func(line []byte, whole bool) bool {
		start += int64(len(line)) + 1
		return whole && start <= end && visit(line, start)
	})
}

func readLines(source io.Reader, visit func(line []byte, whole bool) bool) error {
	reader := bufio.NewReaderSize(source, 256<<10)
	var long []byte
	for {
		line, err := reader.ReadSlice('\n')
		if err == bufio.ErrBufferFull {
			long = append(long, line...)
			continue
		}
		if len(long) > 0 {
			long = append(long, line...)
			line = long
		}
		if err != nil {
			if err == io.EOF {
				if len(line) > 0 {
					visit(line, false)
				}
				return nil
			}
			return err
		}
		if !visit(line[:len(line)-1], true) {
			return nil
		}
		if cap(long) > 4<<20 {
			long = nil // one huge line must not keep its buffer for the rest of the file
		}
		long = long[:0]
	}
}
