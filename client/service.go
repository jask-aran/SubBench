package main

import (
	"errors"
	"fmt"
	"html"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/jask-aran/SubBench/client/collect"
	"github.com/jask-aran/SubBench/client/usage"
)

const (
	unitName = "subbench.service"
	label    = "com.subbench.collector"
)

// service installs the collector as a systemd user unit on Linux or a launchd agent on macOS.
func service(command, provider string, dryRun bool) error {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		return errors.New("`subbench service` supports Linux and macOS. Run `subbench watch` under your own supervisor instead")
	}
	linux := runtime.GOOS == "linux"
	home := usage.Home()
	config := os.Getenv("XDG_CONFIG_HOME")
	if config == "" {
		config = filepath.Join(home, ".config")
	}
	path := filepath.Join(usage.Expand(config), "systemd", "user", unitName)
	log := filepath.Join(home, "Library", "Logs", "subbench.log")
	domain := fmt.Sprintf("gui/%d", os.Getuid())
	if !linux {
		path = filepath.Join(home, "Library", "LaunchAgents", label+".plist")
	}
	_, err := os.Lstat(path)
	installed := err == nil
	run := func(name string, args ...string) error {
		out, err := exec.Command(name, args...).CombinedOutput()
		if err != nil {
			return fmt.Errorf("%s: %s", strings.Join(append([]string{name}, args...), " "), strings.TrimSpace(string(out)))
		}
		return nil
	}
	show := func(name string, args ...string) error {
		c := exec.Command(name, args...)
		c.Stdout, c.Stderr = os.Stdout, os.Stderr
		return c.Run()
	}
	switch command {
	case "install":
		program, err := os.Executable()
		if err != nil {
			return err
		}
		if program, err = filepath.EvalSymlinks(program); err != nil {
			return err
		}
		text := unit(program, provider, home)
		if !linux {
			text = plist(program, provider, home, log)
		}
		if dryRun {
			fmt.Printf("# %s\n%s\n", path, text)
			return nil
		}
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return err
		}
		// A unit installed by hand is often a link into a checkout; replace the link, not the file.
		if installed {
			if err := os.Remove(path); err != nil {
				return err
			}
		}
		if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
			return err
		}
		if linux {
			for _, args := range [][]string{{"daemon-reload"}, {"enable", unitName}, {"restart", unitName}} {
				if err := run("systemctl", append([]string{"--user"}, args...)...); err != nil {
					return err
				}
			}
			out, _ := exec.Command("loginctl", "show-user", os.Getenv("USER"), "--property=Linger").Output()
			if strings.TrimSpace(string(out)) == "Linger=no" {
				fmt.Println("It stops when you log out. To keep it running: loginctl enable-linger")
			}
		} else {
			_ = run("launchctl", "bootout", domain, path) // not loaded yet is fine
			if err := run("launchctl", "bootstrap", domain, path); err != nil {
				return err
			}
		}
		fmt.Printf("Installed %s and started it. `subbench service logs` shows what it is doing.\n", path)
		return nil
	case "uninstall":
		if !installed {
			fmt.Println("Not installed.")
			return nil
		}
		if linux {
			_ = run("systemctl", "--user", "disable", "--now", unitName)
		} else {
			_ = run("launchctl", "bootout", domain, path)
		}
		if err := os.Remove(path); err != nil {
			return err
		}
		if linux {
			_ = run("systemctl", "--user", "daemon-reload")
		}
		fmt.Printf("Stopped and removed %s.\n", path)
		return nil
	case "status":
		if !installed {
			return errors.New("not installed. `subbench service install` starts the collector at login")
		}
		if linux {
			return show("systemctl", "--user", "status", "--no-pager", "--lines=0", unitName)
		}
		return show("launchctl", "print", domain+"/"+label)
	case "logs":
		if linux {
			return show("journalctl", "--user", "-u", unitName, "-n", "60", "--no-pager")
		}
		return show("tail", "-n", "60", log)
	}
	return fmt.Errorf("unknown service command %q: install, uninstall, status or logs", command)
}

func unit(program, provider, home string) string {
	if strings.ContainsAny(program, " \t\"'\\") {
		program = `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(program) + `"`
	}
	return fmt.Sprintf(`[Unit]
Description=SubBench subscription usage collector
After=network-online.target

[Service]
Type=simple
Environment=PATH=%s/.local/bin:/home/linuxbrew/.linuxbrew/bin:/usr/local/bin:/usr/bin:/bin
EnvironmentFile=-%s
ExecStart=%s watch --provider %s
Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
`, home, collect.ConfigPath(), program, provider)
}

func plist(program, provider, home, log string) string {
	text := func(s string) string { return "<string>" + html.EscapeString(s) + "</string>" }
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>` + text(label) + `
	<key>ProgramArguments</key>
	<array>` + text(program) + text("watch") + text("--provider") + text(provider) + `</array>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
	<key>ThrottleInterval</key><integer>30</integer>
	<key>EnvironmentVariables</key>
	<dict><key>PATH</key>` + text(home+"/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin") + `</dict>
	<key>StandardOutPath</key>` + text(log) + `
	<key>StandardErrorPath</key>` + text(log) + `
</dict>
</plist>
`
}
