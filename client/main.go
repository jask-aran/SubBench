// Command subbench is SubBench's collector: it measures what coding-agent subscriptions
// deliver on this machine and sends the anonymous result to a SubBench site.
package main

import (
	"bufio"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"runtime/debug"
	"slices"
	"strings"
	"syscall"
	"time"

	_ "modernc.org/sqlite"

	"github.com/jask-aran/SubBench/client/collect"
	"github.com/jask-aran/SubBench/client/estimate"
	"github.com/jask-aran/SubBench/client/idle"
	"github.com/jask-aran/SubBench/client/py"
	"github.com/jask-aran/SubBench/client/store"
	"github.com/jask-aran/SubBench/client/usage"
)

const help = `subbench measures what coding-agent subscriptions deliver, from this machine's own logs.

  subbench status [--refresh]                             what each plan is worth here, and is the collector running
  subbench watch [--provider all|claude|codex] [--once]   collect continuously, or once
  subbench service install|uninstall|status|logs          run the collector at login
  subbench config path|show|set KEY [VALUE]|unset KEY     the configuration file; without VALUE, set asks for it
  subbench share [on|off]                                 what this machine shares; off also deletes it from the site
  subbench doctor                                         what this machine can measure and send
  subbench privacy [log|preview]                          what is read, kept and sent
  subbench version

--database PATH before the command names another database.
The reports (values, chart, frontier, data, detail) are in the Python client,
subbench-reports. When it is installed, they work here too.
`

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "subbench:", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) > 0 && args[0] == "_pass" {
		debug.SetGCPercent(50)
		return collect.Worker(args[1:])
	}
	all := args
	collect.LoadConfig()
	database := collect.DefaultDatabase()
	if len(args) > 1 && args[0] == "--database" {
		database, args = usage.Expand(args[1]), args[2:]
	}
	if len(args) == 0 {
		fmt.Print(help)
		return nil
	}
	command, args := args[0], args[1:]
	sub := ""
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		sub = args[0]
	}
	open := func(work func(db *store.DB) error) error {
		db, err := store.Open(database)
		if err != nil {
			return fmt.Errorf("cannot open %s: %w", database, err)
		}
		return errors.Join(work(db), db.Close())
	}
	switch command {
	case "watch":
		return watch(database, args, open)
	case "service":
		flags := flag.NewFlagSet("service", flag.ContinueOnError)
		provider := flags.String("provider", "all", "all, claude or codex")
		dryRun := flags.Bool("dry-run", false, "print the unit instead of installing it")
		if err := flags.Parse(args[min(1, len(args)):]); err != nil {
			return err
		}
		if _, err := providers(*provider); err != nil {
			return err
		}
		return service(sub, *provider, *dryRun)
	case "config":
		return config(sub, args)
	case "status":
		flags := flag.NewFlagSet("status", flag.ContinueOnError)
		refresh := flags.Bool("refresh", false, "compute the figures again")
		asJSON := flags.Bool("json", false, "machine-readable, from subbench-reports")
		if err := flags.Parse(args); err != nil {
			return err
		}
		if *asJSON {
			return reports(all)
		}
		return open(func(db *store.DB) error {
			text, err := collect.Status(db, *refresh)
			fmt.Print(text)
			return err
		})
	case "doctor":
		return open(func(db *store.DB) error {
			text, good, err := collect.Doctor(db)
			fmt.Print(text)
			if err == nil && !good {
				err = errors.New("not ready")
			}
			return err
		})
	case "share":
		return share(sub, open)
	case "sync":
		if sub == "reset" {
			return reports(all)
		}
		return open(func(db *store.DB) error { return sync(db, sub) })
	case "privacy":
		return privacy(sub, open)
	case "version", "--version":
		fmt.Println("subbench " + collect.Version)
		return nil
	case "help", "-h", "--help":
		fmt.Print(help)
		return nil
	case "_usage", "_reports": // what tests/test_go_client.py compares
		return compare(command, args, open)
	}
	return reports(all)
}

// reports hands a command over to the Python client, which this process becomes.
func reports(args []string) error {
	program, err := exec.LookPath("subbench-reports")
	if err != nil {
		return fmt.Errorf("unknown command %q here; `subbench help` lists what is, and the reports need subbench-reports", strings.Join(args, " "))
	}
	return syscall.Exec(program, append([]string{"subbench-reports"}, args...), os.Environ())
}

func providers(name string) ([]string, error) {
	switch name {
	case "all":
		return []string{"claude", "codex"}, nil
	case "claude", "codex":
		return []string{name}, nil
	}
	return nil, fmt.Errorf("unknown provider %q: all, claude or codex", name)
}

func watch(database string, args []string, open func(func(*store.DB) error) error) error {
	flags := flag.NewFlagSet("watch", flag.ContinueOnError)
	provider := flags.String("provider", "all", "all, claude or codex")
	interval := flags.Float64("interval", 2, "seconds between looks at the logs")
	debounce := flags.Float64("debounce", 60, "seconds to wait after a change")
	reconcile := flags.Float64("reconcile", 21600, "most seconds between collections")
	runner := flags.String("runner", "native", "native, npx, bunx or pnpm")
	once := flags.Bool("once", false, "collect once and stop")
	if err := flags.Parse(args); err != nil {
		return err
	}
	names, err := providers(*provider)
	if err != nil {
		return err
	}
	if _, ok := collect.Runners[*runner]; !ok {
		return fmt.Errorf("unknown runner %q: native, npx, bunx or pnpm", *runner)
	}
	if *interval <= 0 || *debounce < 0 || *reconcile <= 0 {
		return errors.New("watch intervals must be positive")
	}
	if *once {
		return open(func(db *store.DB) error {
			if !collect.Once(db, *runner, names) {
				return errors.New("a provider could not be collected")
			}
			return nil
		})
	}
	debug.SetGCPercent(20)
	seconds := func(s float64) time.Duration { return time.Duration(s * float64(time.Second)) }
	options := idle.Options{Database: database, Runner: *runner, Providers: names,
		Interval: seconds(*interval), Debounce: seconds(*debounce), Reconcile: seconds(*reconcile)}
	return idle.Loop(options, idle.Worker(options), collect.Uptime, idle.Stopped(), collect.Emit)
}

func config(sub string, args []string) error {
	path := collect.ConfigPath()
	switch {
	case sub == "path":
		fmt.Println(path)
	case sub == "show":
		text, _ := os.ReadFile(path)
		values := collect.ParseConfig(string(text))
		if len(values) == 0 {
			fmt.Printf("%s is empty or missing. `subbench config set SUBBENCH_PUSH_URL <url>` starts it.\n", path)
		}
		for _, pair := range values {
			key, value := pair[0], pair[1]
			if slices.ContainsFunc([]string{"TOKEN", "SECRET", "KEY"}, func(s string) bool { return strings.Contains(key, s) }) && value != "" {
				value = value[:min(4, len(value))] + "…"
			}
			fmt.Printf("%s=%s\n", key, value)
		}
	case sub == "set" && (len(args) == 2 || len(args) == 3):
		var value string
		if len(args) == 3 {
			value = args[2]
		} else { // asked for, so a token stays out of the shell's history
			fmt.Fprintf(os.Stderr, "%s: ", args[1])
			line, err := bufio.NewReader(os.Stdin).ReadString('\n')
			if value = strings.TrimSpace(line); value == "" {
				return errors.Join(errors.New("no value given"), err)
			}
		}
		if err := collect.WriteConfig(args[1], &value); err != nil {
			return err
		}
		fmt.Printf("set %s in %s. `subbench service install` restarts the collector to apply it.\n", args[1], path)
	case sub == "unset" && len(args) == 2:
		if err := collect.WriteConfig(args[1], nil); err != nil {
			return err
		}
		fmt.Printf("removed %s from %s. `subbench service install` restarts the collector to apply it.\n", args[1], path)
	default:
		return errors.New("usage: subbench config path|show|set KEY [VALUE]|unset KEY")
	}
	return nil
}

func sync(db *store.DB, sub string) error {
	switch sub {
	case "push":
		endpoint := os.Getenv("SUBBENCH_PUSH_URL")
		if endpoint == "" {
			return errors.New("this machine sends no full report. `subbench share` shows what it shares")
		}
		token, err := collect.PushToken()
		if err != nil {
			return err
		}
		result, err := collect.Push(db, endpoint, token, nil)
		if err != nil {
			return err
		}
		fmt.Println(result.Message)
		if !result.Drained {
			return errors.New("not everything was sent")
		}
		return nil
	case "status":
		text, err := collect.SyncStatus(db)
		fmt.Print(text)
		return err
	}
	return errors.New("usage: subbench sync push|status|reset")
}

func share(sub string, open func(func(*store.DB) error) error) error {
	switch sub {
	case "on":
		if err := collect.WriteConfig("SUBBENCH_SHARE", nil); err != nil {
			return err
		}
		fmt.Println("Sharing is on. `subbench share` shows what is sent.")
		return open(collect.ShareAgain)
	case "off":
		if err := collect.StopSharing(); err != nil {
			return err
		}
		fmt.Println("Sharing is off, and the site has deleted what this machine sent.")
		return nil
	case "":
		id, err := collect.MachineID()
		if err != nil {
			return err
		}
		if collect.Owner() {
			fmt.Printf("SUBBENCH_PUSH_URL is set, so this machine also sends its full report to %s (`subbench privacy preview`).\n", collect.PushHost())
		}
		if !collect.Sharing() {
			fmt.Println("Sharing is off. `subbench share on` starts it.")
			return nil
		}
		return open(func(db *store.DB) error {
			reports, err := estimate.Reports(db)
			if err != nil {
				return err
			}
			text, err := collect.SharePreview(db, reports)
			if err != nil {
				return err
			}
			fmt.Printf("Shared as machine %s, when it changes:\n%s", id, text)
			return nil
		})
	}
	return errors.New("usage: subbench share [on|off]")
}

func privacy(sub string, open func(func(*store.DB) error) error) error {
	switch sub {
	case "":
		fmt.Print(collect.Statement())
		return nil
	case "log":
		text, err := os.ReadFile(collect.EgressLog())
		if err != nil {
			fmt.Printf("No requests recorded yet in %s.\n", collect.EgressLog())
			return nil
		}
		lines := strings.SplitAfter(string(text), "\n")
		fmt.Print(strings.Join(lines[max(0, len(lines)-201):], ""))
		return nil
	case "preview":
		endpoint := os.Getenv("SUBBENCH_PUSH_URL")
		if endpoint == "" {
			return share("", open)
		}
		return open(func(db *store.DB) error {
			payload, err := collect.Preview(db, endpoint)
			if err == nil {
				fmt.Printf("%s\n", py.Dumps(payload, py.Style{SortKeys: true}))
			}
			return err
		})
	}
	return errors.New("usage: subbench privacy [log|preview]")
}

// compare prints what the two clients must agree on: a provider's usage, or every report as
// of a given moment.
func compare(command string, args []string, open func(func(*store.DB) error) error) error {
	if len(args) != 1 {
		return errors.New("one argument, please")
	}
	if command == "_usage" {
		result := usage.NewReader(args[0], usage.BundledPrices()).Read()
		hours := []any{}
		for _, h := range result.Hours {
			hours = append(hours, []any{h.Hour, h.Model, h.Input, h.Write, h.Read, h.Output, h.Reasoning, h.Requests, h.Cost})
		}
		fmt.Printf("%s\n%s\n", py.Dumps(result.Report, py.Style{Compact: true, SortKeys: true}), py.Dumps(hours, py.Style{}))
		return nil
	}
	at, _, ok := py.FromISO(args[0])
	if !ok {
		return fmt.Errorf("not a time: %s", args[0])
	}
	store.Now = func() time.Time { return at }
	return open(func(db *store.DB) error {
		reports, err := estimate.Reports(db)
		if err != nil {
			return err
		}
		for i, name := range reports.Keys {
			fmt.Printf("%s %s\n", name, py.Dumps(reports.Vals[i], py.Style{}))
		}
		return nil
	})
}
