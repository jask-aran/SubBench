-- D1 schema for the SubBench dashboard.
--
-- account_key and model_key exist because SQLite permits NULL in any PRIMARY KEY that is
-- not INTEGER PRIMARY KEY, and two rows differing only by a NULL do not conflict. Claude
-- entitlement rows have no account_id and aggregate usage rows have no model, so keying
-- on the nullable columns would make ON CONFLICT upserts miss and turn every re-push into
-- duplicate rows instead of a no-op. The nullable columns are kept for reads.

CREATE TABLE IF NOT EXISTS agents (
    agent_id   TEXT PRIMARY KEY,
    label      TEXT,
    first_seen TEXT NOT NULL,
    last_seen  TEXT NOT NULL,
    -- Stored readings for this agent, kept by the Worker's ingest so /api/health need not
    -- count entitlement_snapshots. A database made before this column needs, once:
    --   ALTER TABLE agents ADD COLUMN readings INTEGER NOT NULL DEFAULT 0;
    --   UPDATE agents SET readings = (SELECT COUNT(*) FROM entitlement_snapshots AS e
    --                                 WHERE e.agent_id = agents.agent_id);
    readings   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS entitlement_snapshots (
    agent_id         TEXT NOT NULL,
    observed_at      TEXT NOT NULL,
    provider         TEXT NOT NULL,
    account_id       TEXT,
    account_key      TEXT NOT NULL,
    window           TEXT NOT NULL,
    used_percent     REAL NOT NULL,
    resets_at        TEXT,
    duration_minutes INTEGER,
    source           TEXT NOT NULL,
    -- The plan reported beside the meter. A plan change resizes the entitlement, so the
    -- reader must treat a new plan as a new product rather than a continuation.
    plan             TEXT,
    PRIMARY KEY (agent_id, provider, account_key, window, observed_at)
-- WITHOUT ROWID stores each reading once, in primary-key order: one row write per reading.
-- A rowid table also writes a separate primary-key index. A database made before this
-- change is rebuilt with scripts/d1-entitlements-without-rowid.sql.
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS usage_rows (
    agent_id                TEXT NOT NULL,
    import_key              TEXT NOT NULL,
    imported_at             TEXT NOT NULL,
    last_seen_at            TEXT NOT NULL,
    provider                TEXT NOT NULL,
    account_id              TEXT,
    account_key             TEXT NOT NULL,
    period_start            TEXT,
    model                   TEXT,
    model_key               TEXT NOT NULL,
    input_tokens            INTEGER NOT NULL,
    cached_input_tokens     INTEGER NOT NULL,
    cache_write_tokens      INTEGER NOT NULL,
    cache_read_tokens       INTEGER NOT NULL,
    output_tokens           INTEGER NOT NULL,
    reasoning_output_tokens INTEGER NOT NULL,
    reported_cost_usd       TEXT,
    source_path             TEXT NOT NULL,
    PRIMARY KEY (agent_id, import_key, source_path, model_key)
);

CREATE TABLE IF NOT EXISTS ingest_log (
    id          INTEGER PRIMARY KEY,
    received_at TEXT NOT NULL,
    agent_id    TEXT,
    status      INTEGER NOT NULL,
    detail      TEXT
);

CREATE INDEX IF NOT EXISTS usage_by_series
    ON usage_rows(agent_id, provider, account_key, last_seen_at);
CREATE INDEX IF NOT EXISTS usage_by_import
    ON usage_rows(agent_id, import_key);
-- entitlement_by_series had the same columns as the primary key, so every reading paid a
-- third row write for an index no query needed.
DROP INDEX IF EXISTS entitlement_by_series;
-- Health counts rejections on every poll. Without this, that count scans the whole log.
-- The partial predicate keeps successful ingests from writing the index.
CREATE INDEX IF NOT EXISTS ingest_log_rejected
    ON ingest_log(status) WHERE status >= 400;

-- Reports are computed by the agent and stored verbatim. The Worker serves them; it
-- never derives anything, because a second estimator implementation would drift from the
-- Python one and there would be no way to tell which was right. Raw evidence is stored
-- alongside so server-side derivation stays possible later without backfilling history.
CREATE TABLE IF NOT EXISTS reports (
    agent_id     TEXT NOT NULL,
    kind         TEXT NOT NULL,   -- current | history | models | weights
    generated_at TEXT NOT NULL,
    payload      TEXT NOT NULL,   -- JSON, exactly as the agent computed it
    PRIMARY KEY (agent_id, kind)
);

-- Store pooled estimates so reads and pushes do not repeat the pooling pass.
CREATE TABLE IF NOT EXISTS pooled_reports (
    kind         TEXT PRIMARY KEY,
    generated_at TEXT NOT NULL,
    payload      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pool_state (
    id        INTEGER PRIMARY KEY CHECK (id = 1),
    dirty     INTEGER NOT NULL DEFAULT 0,
    revision  INTEGER NOT NULL DEFAULT 0,
    pooled_at TEXT
);

-- Everyone's measurements (worker/community.js). A machine is a hash of a random key it made; days,
-- not times, are kept, and a machine silent for five weeks is deleted.
CREATE TABLE IF NOT EXISTS community_machines (
    machine   TEXT PRIMARY KEY,
    first_day TEXT NOT NULL,
    last_day  TEXT NOT NULL,
    sent      INTEGER NOT NULL,  -- submissions on last_day
    claude    TEXT,              -- hashes of the accounts it is on
    codex     TEXT
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS community_by_claude ON community_machines(claude) WHERE claude IS NOT NULL;
CREATE INDEX IF NOT EXISTS community_by_codex ON community_machines(codex) WHERE codex IS NOT NULL;

-- Hourly spend that an account's machines leave for each other, encrypted with a key that the
-- server does not have. Only accounts with several machines have any.
CREATE TABLE IF NOT EXISTS community_usage (
    account TEXT NOT NULL,
    machine TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    usage   TEXT NOT NULL,
    PRIMARY KEY (account, machine)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS community_estimates (
    machine      TEXT NOT NULL,
    provider     TEXT NOT NULL,
    plan         TEXT NOT NULL,
    window       TEXT NOT NULL,
    week         TEXT NOT NULL,  -- its Monday
    estimate_usd REAL NOT NULL,
    windows      INTEGER NOT NULL,
    PRIMARY KEY (machine, provider, plan, window, week)
) WITHOUT ROWID;

-- The share of each model, in whole percent, as JSON: {"claude-opus-5-6": 80}.
CREATE TABLE IF NOT EXISTS community_mix (
    machine  TEXT NOT NULL,
    provider TEXT NOT NULL,
    week     TEXT NOT NULL,
    share    TEXT NOT NULL,
    PRIMARY KEY (machine, provider, week)
) WITHOUT ROWID;

-- The last pooling, and what it cost, which decides when the next one runs.
CREATE TABLE IF NOT EXISTS community_state (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    day        TEXT NOT NULL,
    machines   INTEGER NOT NULL,
    rows       INTEGER NOT NULL,   -- community_days.rows then
    reads      INTEGER NOT NULL,   -- by all of that day's poolings
    last_reads INTEGER NOT NULL,
    pooled_at  TEXT NOT NULL
);

-- What each day has added, so that the public cannot use up the account's daily writes.
CREATE TABLE IF NOT EXISTS community_days (
    day      TEXT PRIMARY KEY,
    machines INTEGER NOT NULL,
    rows     INTEGER NOT NULL,
    salt     TEXT NOT NULL
) WITHOUT ROWID;

-- New machines per network today. The network is a hash with that day's salt, and both are
-- deleted when the day is over.
CREATE TABLE IF NOT EXISTS community_networks (
    day      TEXT NOT NULL,
    network  TEXT NOT NULL,
    machines INTEGER NOT NULL,
    PRIMARY KEY (day, network)
) WITHOUT ROWID;

-- Each week's median, kept for the chart after the machines' own rows are deleted.
CREATE TABLE IF NOT EXISTS community_weeks (
    provider     TEXT NOT NULL,
    plan         TEXT NOT NULL,
    window       TEXT NOT NULL,
    week         TEXT NOT NULL,
    machines     INTEGER NOT NULL,
    estimate_usd REAL NOT NULL,
    PRIMARY KEY (provider, plan, window, week)
) WITHOUT ROWID;
