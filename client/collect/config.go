package collect

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/jask-aran/SubBench/client/usage"
)

// ConfigPath is the one configuration file. It is named push.env because it held only the
// push endpoint and token at first, and installed service units name it.
func ConfigPath() string {
	if path := os.Getenv("SUBBENCH_CONFIG"); path != "" {
		return usage.Expand(path)
	}
	base := os.Getenv("XDG_CONFIG_HOME")
	if base == "" {
		base = filepath.Join(usage.Home(), ".config")
	}
	return filepath.Join(usage.Expand(base), "subbench", "push.env")
}

// ParseConfig reads KEY=VALUE lines as systemd's EnvironmentFile does.
func ParseConfig(text string) [][2]string {
	var out [][2]string
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		key, value, ok := strings.Cut(line, "=")
		if key = strings.TrimSpace(key); !ok || key == "" || strings.HasPrefix(line, "#") {
			continue
		}
		value = strings.TrimSpace(value)
		if n := len(value); n >= 2 && value[0] == value[n-1] && (value[0] == '"' || value[0] == '\'') {
			value = value[1 : n-1]
		}
		out = append(out, [2]string{key, value})
	}
	return out
}

// LoadConfig sets every variable the environment does not already define.
func LoadConfig() {
	text, err := os.ReadFile(ConfigPath())
	if err != nil {
		return
	}
	values := map[string]string{} // of a repeated key, the last
	for _, pair := range ParseConfig(string(text)) {
		values[pair[0]] = pair[1]
	}
	for key, value := range values {
		if _, set := os.LookupEnv(key); !set {
			_ = os.Setenv(key, value)
		}
	}
}

// WriteConfig sets one line, or removes it when value is nil, and keeps every other line.
func WriteConfig(key string, value *string) error {
	if key == "" || strings.ContainsAny(key, "= \t\r\n") {
		return fmt.Errorf("not a valid key: %q", key)
	}
	path := ConfigPath()
	text, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	var kept []string
	for _, line := range strings.Split(strings.TrimSuffix(string(text), "\n"), "\n") {
		name, _, _ := strings.Cut(strings.TrimSpace(line), "=")
		if strings.TrimSpace(name) != key && (line != "" || len(kept) > 0) {
			kept = append(kept, line)
		}
	}
	if value != nil {
		kept = append(kept, key+"="+*value)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	// It holds a push token, so it is written whole beside the old one, for its owner only.
	fresh := path + ".new"
	if err := os.WriteFile(fresh, []byte(strings.Join(kept, "\n")+"\n"), 0o600); err != nil {
		return err
	}
	return os.Rename(fresh, path)
}
