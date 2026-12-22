-- applications.updated_at follows stage_updated_at: when an UPDATE changes the date of the stage, updated_at becomes exactly that
-- date and time; any other change of the row sets it to now(), as before (set_updated_at, 0001). A move made now gives both the
-- same now() already; the difference is a stage date set to a time in the past.
--
-- Forward-only: only the trigger of applications gets a function of its own. No table, column or row is added, changed or
-- removed (the rows there keep their updated_at), and the other tables keep set_updated_at().
CREATE FUNCTION set_application_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.stage_updated_at IS NOT NULL AND NEW.stage_updated_at IS DISTINCT FROM OLD.stage_updated_at THEN
    NEW.updated_at := NEW.stage_updated_at;
  ELSE
    NEW.updated_at := now();
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER applications_updated_at ON applications;
CREATE TRIGGER applications_updated_at BEFORE UPDATE ON applications
  FOR EACH ROW EXECUTE FUNCTION set_application_updated_at();
