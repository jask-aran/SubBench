
    INSERT INTO covering_imports
    SELECT n.id, i.id, MAX(i.imported_at)
      FROM imports i CROSS JOIN unpriced_ids n
        ON n.provider = i.provider AND n.account_id IS i.account_id
       AND n.observed_at BETWEEN i.imported_at AND i.last_seen_at
     GROUP BY n.id