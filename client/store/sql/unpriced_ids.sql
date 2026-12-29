
    CREATE TEMP TABLE unpriced_ids AS
    SELECT e.id FROM entitlement_snapshots e
     WHERE NOT EXISTS (
         SELECT 1 FROM priced_points q
          WHERE q.provider = e.provider
            AND q.account_key = COALESCE(e.account_id, '')
            AND q.window = e.window
            AND q.observed_at = e.observed_at
     )