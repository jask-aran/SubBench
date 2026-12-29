
CREATE TABLE IF NOT EXISTS imports (
    id INTEGER PRIMARY KEY,
    imported_at TEXT NOT NULL,
    provider TEXT NOT NULL,
    report TEXT NOT NULL,
    account_id TEXT,
    command TEXT,
    payload_sha256 TEXT NOT NULL,
    raw_json TEXT NOT NULL,
    last_seen_at TEXT,
    UNIQUE(payload_sha256, account_id)
);
CREATE TABLE IF NOT EXISTS usage_rows (
    id INTEGER PRIMARY KEY,
    import_id INTEGER NOT NULL REFERENCES imports(id),
    provider TEXT NOT NULL,
    report TEXT NOT NULL,
    period_start TEXT,
    period_end TEXT,
    model TEXT,
    input_tokens INTEGER NOT NULL,
    cached_input_tokens INTEGER NOT NULL,
    cache_write_tokens INTEGER NOT NULL,
    cache_read_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    reasoning_output_tokens INTEGER NOT NULL,
    reported_cost_usd TEXT,
    source_path TEXT NOT NULL,
    UNIQUE(import_id, source_path, model)
);
CREATE TABLE IF NOT EXISTS entitlement_snapshots (
    id INTEGER PRIMARY KEY,
    observed_at TEXT NOT NULL,
    provider TEXT NOT NULL,
    account_id TEXT,
    window TEXT NOT NULL,
    used_percent REAL NOT NULL,
    resets_at TEXT,
    duration_minutes INTEGER,
    source TEXT NOT NULL,
    -- The plan the provider reported beside this meter. Stored per observation, not per
    -- account: a plan change resizes the entitlement, so quota points before and after
    -- measure different things and must never be mixed into one estimate.
    plan TEXT,
    -- A scoped window only (weekly_<scope>): the share of the weekly limit that 100% of
    -- this meter equals. NULL for every other window.
    allowance_percent REAL,
    UNIQUE(provider, account_id, window, observed_at)
);
CREATE TABLE IF NOT EXISTS accounts (
    account_id TEXT PRIMARY KEY,
    alias TEXT,
    email TEXT,
    plan TEXT,
    first_seen TEXT NOT NULL,
    last_seen TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS push_state (
    endpoint            TEXT PRIMARY KEY,
    agent_id            TEXT NOT NULL,
    entitlement_cursor  TEXT,
    usage_cursor        TEXT,
    last_pushed_at      TEXT,
    last_error          TEXT
);
-- Quota readings with the spend recorded beside them, worked out once and kept. Pricing a
-- reading asks which import was current at that moment and sums the days inside its window,
-- and the answer cannot change once both are in the past. import_seen_at records which
-- import supplied the figure, so the one case that does change is detectable: an import
-- whose last_seen_at moves forward becomes eligible for readings it was not eligible for
-- before, and only those readings are dropped and priced again.
CREATE TABLE IF NOT EXISTS priced_points (
    provider         TEXT NOT NULL,
    account_key      TEXT NOT NULL,
    window           TEXT NOT NULL,
    observed_at      TEXT NOT NULL,
    account_id       TEXT,
    used_percent     REAL NOT NULL,
    resets_at        TEXT,
    duration_minutes INTEGER,
    plan             TEXT,
    cost_usd         REAL NOT NULL,
    cost_age_minutes REAL NOT NULL,
    import_seen_at   TEXT NOT NULL,
    -- The spend of every scoped model family inside this reading's window (0 on a scoped
    -- window, whose cost_usd is already its own family's spend only). scopes.separate
    -- takes it out.
    scoped_cost_usd  REAL NOT NULL DEFAULT 0,
    allowance_percent REAL,
    import_id        INTEGER,
    PRIMARY KEY (provider, account_key, window, observed_at)
);

-- The derived measurements, kept so reading them is not re-deriving them. Every push
-- refreshes this, and the command line reads it rather than replaying the estimator over
-- the whole history to print one table.
CREATE TABLE IF NOT EXISTS reports (
    kind         TEXT PRIMARY KEY,
    generated_at TEXT NOT NULL,
    payload      TEXT NOT NULL
);
-- Spend found after a reading was priced, attributed to that reading's exact time period.
-- The one current case is OpenCode's OpenAI usage: it has per-message timestamps but did
-- not enter Codex's daily imports until OpenCode support arrived, so readings collected
-- before the first OpenCode-inclusive import need the spend added once. New readings get
-- the spend through their import and have no adjustment row.
CREATE TABLE IF NOT EXISTS usage_adjustments (
    provider     TEXT NOT NULL,
    account_key  TEXT NOT NULL,
    window       TEXT NOT NULL,
    observed_at  TEXT NOT NULL,
    cost_usd     REAL NOT NULL,
    reason       TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    PRIMARY KEY (provider, account_key, window, observed_at)
);
-- Invalidation is driven by the handful of imports that moved, and finds the readings they
-- affect by provider, account and moment.
CREATE INDEX IF NOT EXISTS priced_by_reading
    ON priced_points(provider, account_key, observed_at);
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
-- One row per closed reset window: its estimate, and what it was computed from. A window
-- whose readings (evidence) and reference peers (peers) are unchanged is read back rather
-- than recomputed, so each cycle only estimates the open windows. Keyed by estimator
-- version: a changed estimator recomputes everything once, and older rows stay for audit.
CREATE TABLE IF NOT EXISTS window_estimates (
    provider          TEXT NOT NULL,
    account_key       TEXT NOT NULL,
    plan_key          TEXT NOT NULL,
    window            TEXT NOT NULL,
    reset_key         TEXT NOT NULL,
    estimator_version TEXT NOT NULL,
    evidence          TEXT NOT NULL,
    peers             TEXT NOT NULL,
    estimate          TEXT,
    computed_at       TEXT NOT NULL,
    PRIMARY KEY (provider, account_key, plan_key, window, reset_key, estimator_version)
);
-- The reference rate an open window takes from the closed windows of its series, with the
-- peers it came from (regression.PeerPool). One row per series, replaced when a peer closes
-- or changes. Losing it costs one slower refresh.
CREATE TABLE IF NOT EXISTS peer_pools (
    provider          TEXT NOT NULL,
    account_key       TEXT NOT NULL,
    plan_key          TEXT NOT NULL,
    window            TEXT NOT NULL,
    estimator_version TEXT NOT NULL,
    peers             TEXT NOT NULL,
    pool              TEXT NOT NULL,
    PRIMARY KEY (provider, account_key, plan_key, window)
);
-- Spend per hour (UTC), per model, from the built-in log reader. One row per hour and
-- model, updated in place as the hour fills, rather than a snapshot per import: an hour
-- that has closed does not change again. account_id is the account active when the hour
-- last changed, which is the account that spent it. Additive: older databases gain the
-- table on their next open, and nothing reads it in place of the daily imports.
CREATE TABLE IF NOT EXISTS usage_hourly (
    provider                TEXT NOT NULL,
    hour                    TEXT NOT NULL,
    model                   TEXT NOT NULL,
    account_id              TEXT,
    input_tokens            INTEGER NOT NULL,
    cache_write_tokens      INTEGER NOT NULL,
    cache_read_tokens       INTEGER NOT NULL,
    output_tokens           INTEGER NOT NULL,
    reasoning_output_tokens INTEGER NOT NULL,
    requests                INTEGER NOT NULL,
    cost_usd                REAL NOT NULL,
    updated_at              TEXT NOT NULL,
    PRIMARY KEY (provider, hour, model)
);
-- Hourly spend of the other machines on an account (client/store/peers.go).
CREATE TABLE IF NOT EXISTS peer_usage (
    provider   TEXT NOT NULL,
    account_id TEXT NOT NULL,
    machine    TEXT NOT NULL,
    hour       INTEGER NOT NULL,  -- hours since 1970
    model      TEXT NOT NULL,
    cents      INTEGER NOT NULL,
    PRIMARY KEY (provider, account_id, machine, hour, model)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS entitlement_lookup
    ON entitlement_snapshots(provider, window, observed_at);
CREATE INDEX IF NOT EXISTS entitlement_account_lookup
    ON entitlement_snapshots(account_id, provider, window, observed_at);
CREATE INDEX IF NOT EXISTS imports_account_lookup
    ON imports(account_id, provider, imported_at);
-- Pricing a window asks, for every quota reading, which import was current at that moment.
-- The answer orders imports by COALESCE(last_seen_at, imported_at), which no index over
-- the plain columns can serve, so SQLite sorted the account's whole import history into a
-- temporary b-tree once per usage row it scanned. Indexing the expression itself removes
-- the sort: a month of observations took 294 seconds to price and now takes about one.
CREATE INDEX IF NOT EXISTS imports_seen_lookup
    ON imports(provider, account_id, COALESCE(last_seen_at, imported_at));
-- Holds every column that finding the imports around a reading needs. Without it, that
-- search reads past each stored report to reach last_seen_at.
CREATE INDEX IF NOT EXISTS imports_span_lookup
    ON imports(provider, account_id, imported_at, last_seen_at);
