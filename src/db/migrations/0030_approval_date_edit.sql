-- Approval date edit (Super Admin, docs/APPROVAL_DATE_EDIT.md): the Super Admin may change the real date and time a batch was
-- approved at an officer level (Divisional Officer / COEP / Head Office). It changes approval_events.created_at (and the
-- matching audit_logs.created_at), both of which are append-only. This migration relaxes the two triggers to allow ONE extra
-- change: an UPDATE that touches created_at and nothing else, and only inside a transaction that sets a local flag. Everything
-- else stays append-only, and the other append-only tables (application_edits, history_clears, batch_transfers) are untouched.
--
-- Forward-only: it only replaces trigger functions. No table, column, index, constraint or row is added, changed or removed,
-- so it is safe on the live rows (nothing is rewritten; the behaviour is identical until the flag is set, which only this
-- feature's service does, behind the APPROVAL_DATE_EDIT switch).

-- approval_events keeps the Clear History case (migration 0015) exactly, and gains the created_at edit. The flag
-- app.allow_created_at_edit is transaction-local (SET LOCAL); current_setting(..., true) returns NULL when it is not set, so
-- without the flag the function behaves exactly as before.
CREATE OR REPLACE FUNCTION refuse_change_but_clear() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Clear History (0015): mark a row cleared, once, with every other column as it was.
  IF TG_OP = 'UPDATE' AND OLD.cleared_at IS NULL AND NEW.cleared_at IS NOT NULL
     AND (to_jsonb(NEW) - 'cleared_at' - 'history_clear_id') = (to_jsonb(OLD) - 'cleared_at' - 'history_clear_id') THEN
    RETURN NEW;
  END IF;
  -- Approval date edit (0030): change only created_at, when the Super Admin's service has set the transaction-local flag.
  IF TG_OP = 'UPDATE' AND current_setting('app.allow_created_at_edit', true) = 'on'
     AND NEW.created_at IS DISTINCT FROM OLD.created_at
     AND (to_jsonb(NEW) - 'created_at') = (to_jsonb(OLD) - 'created_at') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END $$;

-- audit_logs keeps refuse_change()'s behaviour (0001) but for the created_at edit, behind the same flag. A dedicated function
-- so the other tables that share refuse_change() (application_edits, history_clears, batch_transfers) stay strictly append-only.
CREATE FUNCTION refuse_change_but_date() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND current_setting('app.allow_created_at_edit', true) = 'on'
     AND NEW.created_at IS DISTINCT FROM OLD.created_at
     AND (to_jsonb(NEW) - 'created_at') = (to_jsonb(OLD) - 'created_at') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END $$;
DROP TRIGGER audit_logs_append_only ON audit_logs;
CREATE TRIGGER audit_logs_append_only BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION refuse_change_but_date();
