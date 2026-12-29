
    INSERT INTO unpriced_ids
    SELECT e.id, e.provider, e.account_id, e.observed_at FROM entitlement_snapshots e
     WHERE e.observed_at >= ? OR NOT EXISTS (
         SELECT 1 FROM priced_points q
          WHERE q.provider = e.provider
            AND q.account_key = COALESCE(e.account_id, '')
            AND q.window = e.window
            AND q.observed_at = e.observed_at
     )