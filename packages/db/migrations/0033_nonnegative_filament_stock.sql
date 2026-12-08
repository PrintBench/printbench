-- Queue one deferred balance check per spool per transaction. The queue has
-- no committed rows and lives alongside the internal migration metadata.
CREATE TABLE drizzle.filament_stock_checks (
  transaction_id xid8 NOT NULL,
  spool_id uuid NOT NULL,
  PRIMARY KEY (transaction_id, spool_id)
);
--> statement-breakpoint
CREATE FUNCTION queue_filament_stock_checks() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO drizzle.filament_stock_checks
    SELECT pg_current_xact_id(), spool_id FROM new_stock GROUP BY spool_id ORDER BY spool_id
    ON CONFLICT DO NOTHING;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO drizzle.filament_stock_checks
    SELECT pg_current_xact_id(), spool_id FROM old_stock GROUP BY spool_id ORDER BY spool_id
    ON CONFLICT DO NOTHING;
  ELSE
    INSERT INTO drizzle.filament_stock_checks
    SELECT pg_current_xact_id(), spool_id
    FROM (SELECT spool_id FROM old_stock UNION SELECT spool_id FROM new_stock) AS affected
    ORDER BY spool_id
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
-- Signed entries can arrive in any order during a restore. Check the balance
-- at commit, after all entries in the transaction are visible to this check.
CREATE FUNCTION check_filament_stock_balance() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  balance numeric;
BEGIN
  -- Write the spool row to serialize checks, including at repeatable read.
  -- This non-key lock is compatible with the ledger's foreign-key checks.
  UPDATE filament_spools SET updated_at = updated_at WHERE id = NEW.spool_id;
  IF FOUND THEN
    SELECT coalesce(sum(amount_g), 0) INTO balance
    FROM filament_stock_changes WHERE spool_id = NEW.spool_id;
    IF balance < 0 OR balance = 'NaN'::numeric THEN
      RAISE check_violation USING
        MESSAGE = 'Remaining filament must be a non-negative amount.',
        CONSTRAINT = 'filament_stock_balance_nonnegative';
    END IF;
  END IF;

  DELETE FROM drizzle.filament_stock_checks
  WHERE transaction_id = NEW.transaction_id AND spool_id = NEW.spool_id;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER filament_stock_balance_nonnegative
AFTER INSERT ON drizzle.filament_stock_checks
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION check_filament_stock_balance();
--> statement-breakpoint
CREATE TRIGGER check_filament_stock_after_insert
AFTER INSERT ON filament_stock_changes
REFERENCING NEW TABLE AS new_stock
FOR EACH STATEMENT EXECUTE FUNCTION queue_filament_stock_checks();
--> statement-breakpoint
CREATE TRIGGER check_filament_stock_after_update
AFTER UPDATE ON filament_stock_changes
REFERENCING OLD TABLE AS old_stock NEW TABLE AS new_stock
FOR EACH STATEMENT EXECUTE FUNCTION queue_filament_stock_checks();
--> statement-breakpoint
CREATE TRIGGER check_filament_stock_after_delete
AFTER DELETE ON filament_stock_changes
REFERENCING OLD TABLE AS old_stock
FOR EACH STATEMENT EXECUTE FUNCTION queue_filament_stock_checks();
--> statement-breakpoint
-- Keep prior usage and measurement history. This also handles older inventory
-- exports, where a restored spool may still have a negative ledger balance.
CREATE FUNCTION repair_legacy_filament_stock(spool_ids uuid[] DEFAULT NULL) RETURNS void
LANGUAGE sql AS $$
  WITH deficits AS (
    SELECT spool_id, -sum(amount_g) AS grams
    FROM filament_stock_changes
    WHERE spool_ids IS NULL OR spool_id = ANY(spool_ids)
    GROUP BY spool_id
    HAVING sum(amount_g) < 0
  )
  INSERT INTO filament_stock_changes (spool_id, amount_g, kind, reason)
  SELECT spool_id, least(grams - offset_g, 99999999.99), 'correction',
         'Reset a legacy negative stock balance to zero'
  FROM deficits
  CROSS JOIN LATERAL generate_series(0, grams - 0.01, 99999999.99) AS chunk(offset_g);
$$;
--> statement-breakpoint
SELECT repair_legacy_filament_stock();
