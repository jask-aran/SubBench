package estimate

import (
	"database/sql"

	"github.com/jask-aran/SubBench/client/py"
	"github.com/jask-aran/SubBench/client/store"
)

type savedWindow struct {
	evidence, peers string
	estimate        *Estimate
}

type savedPool struct {
	peers string
	pool  *pool
}

// saved is what earlier cycles computed and this one need not (store.WindowEstimateStore).
type saved struct {
	windows    map[Key]savedWindow
	pools      map[Series]savedPool
	newWindows []Key
	newPools   []Series
}

func (s *saved) keepWindow(key Key, evidence, peers string, e *Estimate) {
	s.windows[key] = savedWindow{evidence, peers, e}
	s.newWindows = append(s.newWindows, key)
}

func (s *saved) keepPool(series Series, peers string, p *pool) {
	s.pools[series] = savedPool{peers, p}
	s.newPools = append(s.newPools, series)
}

func loadSaved(db *store.DB) (*saved, error) {
	s := &saved{windows: map[Key]savedWindow{}, pools: map[Series]savedPool{}}
	rows, err := db.Query(`SELECT provider, account_key, plan_key, window, reset_key, evidence, peers, estimate
		FROM window_estimates WHERE estimator_version = ?`, Version)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var key Key
		var w savedWindow
		var text sql.NullString
		if err := rows.Scan(&key.Provider, &key.Account, &key.Plan, &key.Window, &key.Reset, &w.evidence, &w.peers, &text); err != nil {
			return nil, err
		}
		if text.Valid {
			value, err := py.Parse([]byte(text.String))
			if err != nil {
				continue
			}
			w.estimate = restore(value)
		}
		s.windows[key] = w
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	pools, err := db.Query("SELECT provider, account_key, plan_key, window, peers, pool FROM peer_pools WHERE estimator_version = ?", Version)
	if err != nil {
		return nil, err
	}
	defer pools.Close()
	for pools.Next() {
		var series Series
		var peers, text string
		if err := pools.Scan(&series.Provider, &series.Account, &series.Plan, &series.Window, &peers, &text); err != nil {
			return nil, err
		}
		value, err := py.Parse([]byte(text))
		if err != nil {
			continue
		}
		p := &pool{above: value.Get("above").Num(), upTo: value.Get("up_to").Num(), slope: value.Get("slope").Num()}
		for _, total := range value.Get("totals").Items {
			p.totals = append(p.totals, total.Num())
		}
		s.pools[series] = savedPool{peers, p}
	}
	return s, pools.Err()
}

func (s *saved) flush(db *store.DB) error {
	if len(s.newWindows)+len(s.newPools) == 0 {
		return nil
	}
	return db.Tx(func(tx *sql.Tx) error {
		for _, series := range s.newPools {
			p := s.pools[series]
			totals := make([]any, len(p.pool.totals))
			for i, total := range p.pool.totals {
				totals[i] = total
			}
			text := py.Dumps(py.D("totals", totals, "above", p.pool.above, "up_to", p.pool.upTo, "slope", p.pool.slope), py.Style{})
			if _, err := tx.Exec(`INSERT OR REPLACE INTO peer_pools (provider, account_key, plan_key, window, estimator_version, peers, pool)
				VALUES (?, ?, ?, ?, ?, ?, ?)`, series.Provider, series.Account, series.Plan, series.Window, Version, p.peers, string(text)); err != nil {
				return err
			}
		}
		for _, key := range s.newWindows {
			w := s.windows[key]
			var text any
			if w.estimate != nil {
				text = string(py.Dumps(w.estimate.stored(), py.Style{}))
			}
			if _, err := tx.Exec(`INSERT OR REPLACE INTO window_estimates (provider, account_key, plan_key, window, reset_key,
				estimator_version, evidence, peers, estimate, computed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				key.Provider, key.Account, key.Plan, key.Window, key.Reset, Version, w.evidence, w.peers, text, store.Stamp()); err != nil {
				return err
			}
		}
		return nil
	})
}
