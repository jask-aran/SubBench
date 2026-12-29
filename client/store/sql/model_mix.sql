WITH latest AS (
            SELECT p.provider, p.account_id, p.window, p.resets_at, p.duration_minutes,
                   p.import_id, MAX(p.observed_at) AS observed_at
            FROM priced_points p 
            GROUP BY p.provider, p.account_id, p.window, p.resets_at
        ), chosen AS (
            SELECT l.*,
               DATE(l.resets_at, '-' || COALESCE(
                   l.duration_minutes,
                   CASE l.window WHEN 'five_hour' THEN 300 ELSE 10080 END
               ) || ' minutes', 'localtime') AS window_start_date,
               DATE(l.resets_at, 'localtime') AS window_end_date
            FROM latest l
        )
        SELECT c.provider, c.account_id, c.window, c.resets_at, u.model,
               -- Per-model cost is not available: ccusage reports cost on the aggregate
               -- row and leaves the model breakdowns null, so only tokens are recorded.
               -- Reasoning is a subset of output in both providers' ccusage JSON, so it
               -- is stored but not added. cache_read is Codex's split cache, not a subset
               -- of input in that JSON.
               SUM(u.input_tokens + u.output_tokens + u.cache_read_tokens
                   + u.cache_write_tokens) AS total_tokens
        FROM chosen c
        JOIN usage_rows u ON u.import_id = c.import_id
        WHERE u.model IS NOT NULL
          AND (c.window_start_date IS NULL OR DATE(u.period_start) >= c.window_start_date)
          AND (c.window_end_date IS NULL OR DATE(u.period_start) <= c.window_end_date)
          -- A scoped window meters its own model family only.
          AND (substr(c.window, 1, 7) != 'weekly_'
               OR instr('-' || lower(u.model) || '-', '-' || replace(substr(c.window, 8), '_', '-') || '-') > 0)
        GROUP BY c.provider, c.account_id, c.window, c.resets_at, u.model
        HAVING total_tokens > 0
        ORDER BY c.provider, c.account_id, c.window, c.resets_at, total_tokens DESC