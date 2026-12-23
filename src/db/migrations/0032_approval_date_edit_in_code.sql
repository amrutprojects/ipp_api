-- The approval date edit (docs/APPROVAL_DATE_EDIT.md) is done by the code alone, so the rules of migrations 0030 and 0031 go and
-- the ones from before them are back. Those two files were removed: a database that ran them keeps their names in
-- schema_migrations (harmless), and a new database never runs them. This file works, with the same result, on both.
--
-- Only trigger rules change. No table, column or row is added, changed or removed: every date stays as it is.

-- applications.updated_at is now() at every change (0001).
DROP TRIGGER IF EXISTS applications_updated_at ON applications;
CREATE TRIGGER applications_updated_at BEFORE UPDATE ON applications
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
DROP FUNCTION IF EXISTS set_application_updated_at();

-- audit_logs is append-only (0001).
DROP TRIGGER IF EXISTS audit_logs_append_only ON audit_logs;
CREATE TRIGGER audit_logs_append_only BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
DROP FUNCTION IF EXISTS refuse_change_but_date();

-- approval_events is append-only but for Clear History (0015).
CREATE OR REPLACE FUNCTION refuse_change_but_clear() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.cleared_at IS NULL AND NEW.cleared_at IS NOT NULL
     AND (to_jsonb(NEW) - 'cleared_at' - 'history_clear_id') = (to_jsonb(OLD) - 'cleared_at' - 'history_clear_id') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END $$;
