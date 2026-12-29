// Package idle is the collector while nothing is happening, which is nearly always. It looks
// at file metadata and starts a worker, another process of this program, for each collection
// pass. The worker's memory goes back to the system when it ends, so this process stays small.
// It is a port of subbench/idle.py and incremental.py.
package idle

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"runtime/debug"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/jask-aran/SubBench/client/usage"
)

// refreshEvery is the clock deriving and pushing run on. A slow or unreachable server then
// never delays a quota reading.
const refreshEvery = 1800 * time.Second

type stamp struct{ size, mtime int64 }

// logWatch reports whether any of a provider's logs changed since the last scan.
type logWatch struct {
	provider string
	known    map[string]stamp
	current  map[string]stamp
}

func (w *logWatch) changed() bool {
	if w.current == nil {
		w.current = map[string]stamp{}
	}
	clear(w.current)
	for _, path := range usage.Discover(w.provider) {
		if info, err := os.Stat(path); err == nil {
			w.current[path] = stamp{info.Size(), info.ModTime().UnixNano()}
		}
	}
	changed := w.known == nil || len(w.known) != len(w.current)
	for path, now := range w.current {
		if changed {
			break
		}
		before, ok := w.known[path]
		changed = !ok || before != now
	}
	w.known, w.current = w.current, w.known
	return changed
}

// loginStamp moves when the active Codex account may have: codex-auth rewrites both files.
func loginStamp(provider string) (s stamp) {
	if provider != "codex" {
		return s
	}
	for _, path := range []string{usage.AuthFile(), usage.RegistryFile()} {
		if info, err := os.Stat(path); err == nil {
			s.size += info.Size()
			s.mtime = max(s.mtime, info.ModTime().UnixNano())
		}
	}
	return s
}

// Options is how the loop runs.
type Options struct {
	Database, Runner              string
	Providers                     []string
	Interval, Debounce, Reconcile time.Duration
}

// Run is one pass: the providers to collect, and whether to derive and push. It answers with
// how long until each deferred meter may be read again.
type Run func(due []string, refresh bool) (map[string]time.Duration, error)

type watched struct {
	logs      logWatch
	login     stamp
	waiting   bool // a change is waiting for its burst of writes to end
	since     time.Duration
	debounce  time.Duration
	collected time.Duration
}

// Loop collects after a change, or when a reconciliation is due, until stop is closed.
func Loop(o Options, run Run, uptime func() time.Duration, stop <-chan struct{}, emit func(string)) error {
	states := make([]*watched, len(o.Providers))
	for i, provider := range o.Providers {
		states[i] = &watched{logs: logWatch{provider: provider}, login: loginStamp(provider)}
	}
	refreshed, everRefreshed := time.Duration(0), false
	ticker := time.NewTicker(o.Interval)
	defer ticker.Stop()
	for {
		now := uptime()
		var due []string
		for i, provider := range o.Providers {
			s := states[i]
			if s.logs.changed() {
				if !s.waiting {
					s.waiting, s.since = true, now
				}
				s.debounce = o.Debounce
			}
			if login := loginStamp(provider); login != s.login {
				s.login, s.waiting, s.since, s.debounce = login, true, now, 0
				emit(time.Now().UTC().Format("2006-01-02T15:04:05+00:00") + " " + provider + ": active-account change detected, reconciling")
			}
			if s.waiting && now-s.since >= s.debounce || now-s.collected >= o.Reconcile {
				due = append(due, provider)
			}
		}
		// The first cycle derives, so a restart does not leave the figures half an hour behind.
		refresh := !everRefreshed || now-refreshed >= refreshEvery
		if len(due) > 0 || refresh {
			retries, err := run(due, refresh)
			if err != nil {
				select {
				case <-stop: // Ctrl-C reaches the worker too
					return nil
				case <-time.After(100 * time.Millisecond):
					return err
				}
			}
			for i, provider := range o.Providers {
				for _, name := range due {
					if name == provider {
						states[i].collected, states[i].waiting = now, false
						if wait, ok := retries[provider]; ok {
							states[i].waiting, states[i].since, states[i].debounce = true, now, wait
						}
					}
				}
			}
			if refresh {
				refreshed, everRefreshed = now, true
			}
			Shrink()
		}
		select {
		case <-stop:
			return nil
		case <-ticker.C:
		}
	}
}

// Worker runs each pass in a new process of this program. What a pass must remember for the
// next comes back through a pipe and is handed on unread.
func Worker(o Options) Run {
	run := fmt.Sprintf("%d-%d", os.Getpid(), time.Now().UnixNano())
	var memory []byte
	return func(due []string, refresh bool) (map[string]time.Duration, error) {
		program, err := os.Executable()
		if err != nil {
			return nil, err
		}
		given, give, err := os.Pipe()
		if err != nil {
			return nil, err
		}
		defer given.Close()
		defer give.Close()
		answer, answers, err := os.Pipe()
		if err != nil {
			return nil, err
		}
		defer answer.Close()
		defer answers.Close()
		flag := "0"
		if refresh {
			flag = "1"
		}
		worker := exec.Command(program, "_pass", o.Database, o.Runner, run, strings.Join(due, ","), flag, "3", "4")
		worker.Stdout, worker.Stderr, worker.ExtraFiles = os.Stdout, os.Stderr, []*os.File{given, answers}
		if err := worker.Start(); err != nil {
			return nil, err
		}
		given.Close()
		answers.Close()
		_, _ = give.Write(memory) // a worker that died early says so in its status
		give.Close()
		reply, readErr := io.ReadAll(answer)
		if err := errors.Join(worker.Wait(), readErr); err != nil {
			return nil, fmt.Errorf("collection worker failed: %w", err)
		}
		head, rest, ok := bytes.Cut(reply, []byte("\n"))
		if !ok {
			return nil, errors.New("collection worker ended without an answer")
		}
		memory = bytes.Clone(rest)
		retries := map[string]time.Duration{}
		for _, item := range strings.Fields(string(head))[1:] {
			name, seconds, _ := strings.Cut(item, "=")
			if wait, err := strconv.ParseFloat(seconds, 64); err == nil {
				retries[name] = time.Duration(wait * float64(time.Second))
			}
		}
		return retries, nil
	}
}

// Shrink gives back what this process no longer needs: the heap a pass left, and the pages of
// the program itself, most of which only a worker runs. The system reads those from the file
// again if they are wanted.
func Shrink() {
	debug.FreeOSMemory()
	program, err := os.Readlink("/proc/self/exe")
	if err != nil {
		return
	}
	maps, err := os.ReadFile("/proc/self/maps")
	if err != nil {
		return
	}
	var ranges [][2]uintptr
	for _, line := range strings.Split(string(maps), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 6 || !strings.HasPrefix(fields[5], "/") {
			continue
		}
		if fields[5] != program {
			return // dynamically linked: a read-only page may hold addresses the loader wrote
		}
		from, to, _ := strings.Cut(fields[0], "-")
		start, err1 := strconv.ParseUint(from, 16, 64)
		end, err2 := strconv.ParseUint(to, 16, 64)
		if fields[1][1] == '-' && err1 == nil && err2 == nil {
			ranges = append(ranges, [2]uintptr{uintptr(start), uintptr(end - start)})
		}
	}
	for _, r := range ranges {
		_, _, _ = syscall.Syscall(syscall.SYS_MADVISE, r[0], r[1], 4) // MADV_DONTNEED
	}
}

// Stopped is closed when the user or the service manager asks the program to end.
func Stopped() <-chan struct{} {
	signals, stop := make(chan os.Signal, 1), make(chan struct{})
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	go func() { <-signals; close(stop) }()
	return stop
}
