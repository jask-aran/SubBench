
    WITH matched AS (
        SELECT e.provider, e.account_id, e.window, e.observed_at, e.used_percent,
               e.resets_at, e.duration_minutes, e.plan, e.allowance_percent,
               -- Without a covering import, the one confirmed last before the reading.
               COALESCE((SELECT c.import_id FROM covering_imports c WHERE c.id = e.id),
                        (SELECT i.id FROM imports i
                          WHERE i.provider = e.provider AND i.account_id IS e.account_id
                            -- The + lets the index on this expression serve the comparison.
                            AND COALESCE(i.last_seen_at, i.imported_at) <= +e.observed_at
                          ORDER BY COALESCE(i.last_seen_at, i.imported_at) DESC LIMIT 1)) AS import_id,

               DATE(e.resets_at, '-' || COALESCE(
                   e.duration_minutes,
                   CASE e.window WHEN 'five_hour' THEN 300 ELSE 10080 END
               ) || ' minutes', 'localtime') AS window_start_date,
               DATE(e.resets_at, 'localtime') AS window_end_date
          FROM unpriced_ids n JOIN entitlement_snapshots e ON e.id = n.id
    ), scoped AS MATERIALIZED (  -- or SQLite finds the import again for every usage row
        SELECT m.*, MIN(COALESCE(i.last_seen_at, i.imported_at), m.observed_at) AS import_seen_at,
               -- Whole seconds: SQLite versions differ on whether 08.999 is 8 or 9.
               (unixepoch(substr(m.observed_at, 1, 19))
                - unixepoch(substr(MIN(COALESCE(i.last_seen_at, i.imported_at), m.observed_at), 1, 19))) / 60.0 AS cost_age_minutes
          FROM matched m JOIN imports i ON i.id = m.import_id
    ), priced AS (
        SELECT s.*,
               (CASE WHEN substr(s.window, 1, 7) = 'weekly_' THEN
               -- A scoped window: the spend of its own model family only.
               (SELECT COALESCE(SUM(COALESCE(
                       CAST(u.reported_cost_usd AS REAL),
                       CAST(json_extract((SELECT i.raw_json FROM imports i WHERE i.id = u.import_id),
                                         u.source_path || '.cost') AS REAL),
                       0.0)), 0.0)
                  FROM usage_rows u
                 WHERE u.import_id = s.import_id AND u.model IS NOT NULL
                   AND instr('-' || lower(u.model) || '-', '-' || replace(substr(s.window, 8), '_', '-') || '-') > 0
                   AND (
                            (s.window_start_date IS NULL OR DATE(u.period_start) >= s.window_start_date)
                        AND (s.window_end_date IS NULL OR DATE(u.period_start) <= s.window_end_date)))
               ELSE
               (SELECT COALESCE(SUM(CAST(COALESCE(u.reported_cost_usd, '0') AS REAL)), 0.0)
                  FROM usage_rows u
                 WHERE u.import_id = s.import_id
                   -- An undated row cannot be placed in or out of the window. Counting it
                   -- keeps the numerator whole; dropping it would silently report $0.
                   AND (u.period_start IS NULL OR (
                            (s.window_start_date IS NULL OR DATE(u.period_start) >= s.window_start_date)
                        AND (s.window_end_date IS NULL OR DATE(u.period_start) <= s.window_end_date)))
               ) END
               + COALESCE((SELECT a.cost_usd FROM usage_adjustments a
                            WHERE a.provider = s.provider
                              AND a.account_key = COALESCE(s.account_id, '')
                              AND a.window = s.window
                              AND a.observed_at = s.observed_at), 0.0)
               ) AS cost_usd,
               CASE WHEN substr(s.window, 1, 7) = 'weekly_'
                      OR NOT EXISTS (SELECT 1 FROM temp.subbench_scopes) THEN 0.0 ELSE
               -- Every scoped family's spend inside this window, for scopes.separate.
               (SELECT COALESCE(SUM(COALESCE(
                       CAST(u.reported_cost_usd AS REAL),
                       CAST(json_extract((SELECT i.raw_json FROM imports i WHERE i.id = u.import_id),
                                         u.source_path || '.cost') AS REAL),
                       0.0)), 0.0)
                  FROM usage_rows u
                 WHERE u.import_id = s.import_id AND u.model IS NOT NULL
                   AND EXISTS (SELECT 1 FROM temp.subbench_scopes sc
                                WHERE instr('-' || lower(u.model) || '-', '-' || replace(sc.scope, '_', '-') || '-') > 0)
                   AND (
                            (s.window_start_date IS NULL OR DATE(u.period_start) >= s.window_start_date)
                        AND (s.window_end_date IS NULL OR DATE(u.period_start) <= s.window_end_date)))
               END AS scoped_cost_usd
          FROM scoped s
    )
