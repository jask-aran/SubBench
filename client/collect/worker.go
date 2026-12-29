package collect

import (
	"bytes"
	"compress/flate"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"

	"github.com/jask-aran/SubBench/client/store"
	"github.com/jask-aran/SubBench/client/usage"
)

// readerCache is what the log readers have read, kept beside the database between passes. It
// belongs to one run of the collector and one build of it: a restart reads the logs again,
// which is also when new prices take effect. Losing it costs a full read, never a figure.
type readerCache struct {
	db     *sql.DB
	stamps map[string]string
}

func openCache(path, owner string) (*readerCache, error) {
	if program, err := os.Executable(); err == nil {
		if info, err := os.Stat(program); err == nil {
			owner += fmt.Sprintf(" go %d %d", info.Size(), info.ModTime().UnixNano())
		}
	}
	open := func() (*sql.DB, error) {
		// For its owner only: it names sessions and projects, as the logs do.
		file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
		if err != nil {
			return nil, err
		}
		file.Close()
		db, err := sql.Open("sqlite", "file:"+path+"?_pragma=journal_mode(MEMORY)&_pragma=synchronous(OFF)")
		if err != nil {
			return nil, err
		}
		db.SetMaxOpenConns(1)
		_, err = db.Exec(`CREATE TABLE IF NOT EXISTS owner (owner TEXT);
			CREATE TABLE IF NOT EXISTS parts (provider TEXT, name TEXT, stamp TEXT, data BLOB, PRIMARY KEY (provider, name))`)
		if err != nil {
			db.Close()
		}
		return db, err
	}
	if db, err := open(); err == nil {
		var known string
		if db.QueryRow("SELECT owner FROM owner").Scan(&known) == nil && known == owner {
			return &readerCache{db: db}, nil
		}
		db.Close()
	}
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	db, err := open()
	if err != nil {
		return nil, err
	}
	_, err = db.Exec("INSERT INTO owner VALUES (?)", owner)
	return &readerCache{db: db}, err
}

type part struct {
	stamp string
	value any
}

// parts is a reader in pieces, each with a stamp that moves when the piece does.
func parts(r *usage.Reader) map[string]part {
	out := map[string]part{
		":prices":   {strings.Join(r.Prices.UnknownNames(), "|"), r.Prices},
		":opencode": {r.OpenCode.Stamp, &r.OpenCode},
		":bursts":   {fmt.Sprint(r.Bursts), r.Bursts}, // fmt prints a map in key order
	}
	for path, f := range r.Claude {
		out[path] = part{fmt.Sprintf("%d:%d", f.Inode, f.Offset), f}
	}
	for path, f := range r.Codex {
		out[path] = part{fmt.Sprintf("%d:%d:%d:%d", f.Inode, f.Offset, f.Size, f.Mtime), f}
	}
	return out
}

func (c *readerCache) load(provider string) (*usage.Reader, error) {
	r := usage.NewReader(provider, nil)
	c.stamps = map[string]string{}
	rows, err := c.db.Query("SELECT name, stamp, data FROM parts WHERE provider = ?", provider)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var name, stamp string
		var data sql.RawBytes
		if err := rows.Scan(&name, &stamp, &data); err != nil {
			return nil, err
		}
		var target any
		switch {
		case name == ":prices":
			r.Prices = usage.NewPrices(nil)
			target = r.Prices
		case name == ":opencode":
			target = &r.OpenCode
		case name == ":bursts":
			target = &r.Bursts
		case provider == "claude":
			r.Claude[name] = &usage.ClaudeFile{}
			target = r.Claude[name]
		default:
			r.Codex[name] = &usage.CodexFile{}
			target = r.Codex[name]
		}
		if err := json.NewDecoder(flate.NewReader(bytes.NewReader(data))).Decode(target); err != nil {
			return nil, err
		}
		c.stamps[name] = stamp
	}
	return r, rows.Err()
}

func (c *readerCache) save(provider string, r *usage.Reader) error {
	tx, err := c.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback() //nolint:errcheck // does nothing after a commit
	current := parts(r)
	for name := range c.stamps {
		if _, ok := current[name]; !ok {
			if _, err := tx.Exec("DELETE FROM parts WHERE provider = ? AND name = ?", provider, name); err != nil {
				return err
			}
		}
	}
	var buffer bytes.Buffer
	writer, err := flate.NewWriter(io.Discard, flate.BestSpeed)
	if err != nil {
		return err
	}
	for name, p := range current {
		if old, ok := c.stamps[name]; ok && old == p.stamp {
			continue
		}
		buffer.Reset()
		writer.Reset(&buffer)
		if err := json.NewEncoder(writer).Encode(p.value); err != nil {
			return err
		}
		if err := writer.Close(); err != nil {
			return err
		}
		if _, err := tx.Exec("INSERT OR REPLACE INTO parts VALUES (?, ?, ?, ?)", provider, name, p.stamp, buffer.Bytes()); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// Emit prints one line of the service's log.
func Emit(message string) { fmt.Println(message) }

// Once is one pass over the providers in this process, with the logs read from the start.
func Once(db *store.DB, runner string, providers []string) bool {
	p := &Pass{DB: db, Runner: runner, Emit: Emit, Reader: func(provider string) *usage.Reader {
		return usage.NewReader(provider, usage.DefaultPrices(FetchPrices))
	}}
	good := true
	for _, provider := range providers {
		good = p.Collect(provider) && good
	}
	p.Refresh()
	return good
}

// Worker is one pass in its own process, started by the idle watcher (idle.Pass). It is told
// what the last one remembered on one descriptor and answers on another.
func Worker(arguments []string) error {
	if len(arguments) != 7 {
		return fmt.Errorf("a worker takes 7 arguments, not %d", len(arguments))
	}
	path, runner, run, due, refresh := arguments[0], arguments[1], arguments[2], arguments[3], arguments[4]
	in, err := strconv.Atoi(arguments[5])
	if err != nil {
		return err
	}
	out, err := strconv.Atoi(arguments[6])
	if err != nil {
		return err
	}
	source := os.NewFile(uintptr(in), "memory")
	remembered, err := io.ReadAll(source)
	source.Close()
	if err != nil {
		return err
	}
	p := &Pass{Runner: runner, Emit: Emit}
	if len(remembered) > 0 {
		if err := json.Unmarshal(remembered, &p.Memory); err != nil {
			return err
		}
	}
	if p.DB, err = store.Open(path); err != nil {
		return err
	}
	defer p.DB.Close()

	head := "ok"
	if due != "" {
		var cache *readerCache
		if runner == "native" {
			if cache, err = openCache(path+".reader-cache", run); err != nil {
				return err
			}
			defer cache.db.Close()
		}
		var reader *usage.Reader
		p.Reader = func(string) *usage.Reader { return reader }
		retries := ""
		for _, provider := range strings.Split(due, ",") {
			if cache != nil {
				if reader, err = cache.load(provider); err != nil {
					return err
				}
				if reader.Prices == nil {
					reader.Prices = usage.DefaultPrices(FetchPrices)
				}
			}
			if !p.Collect(provider) {
				head = "failed"
			}
			if cache != nil {
				if err := cache.save(provider, reader); err != nil {
					return err
				}
				reader = nil
			}
			if wait, ok := p.RetryIn(provider); ok {
				retries += fmt.Sprintf(" %s=%g", provider, wait)
			}
		}
		head += retries
	}
	if refresh == "1" {
		p.Refresh()
	}
	memory, err := json.Marshal(p.Memory)
	if err != nil {
		return err
	}
	answer := os.NewFile(uintptr(out), "answer")
	if _, err := answer.Write(append([]byte(head+"\n"), memory...)); err != nil {
		return err
	}
	return answer.Close()
}
