-- Clear History, Change Batch and Add Candidates (docs/SARTHI_LINK.md; D:\Sarthi\PLAN_Clear_History_Change_Batch.md).
-- Only additions and wider checks: a server still running the code from before this keeps working.

-- ------------------------------------------------------------------------------------------------------------ clear history
-- The Auditor clears the approval and rejection history of one form that is back with them. Nothing is deleted: the rows are
-- marked as cleared (cleared_at, history_clear_id), once, and every screen and rule then reads only what is not cleared.
-- history_clears is the permanent record of each clear: who, which form, when, and how many rows it marked. Only an ADMIN of
-- this panel sees it; Sarthi keeps its own record and shows it to nobody.
CREATE TABLE history_clears (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq            bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  application_id uuid NOT NULL REFERENCES applications (id) ON DELETE RESTRICT,
  panel_user_id  uuid NOT NULL REFERENCES panel_users (id) ON DELETE RESTRICT,
  actor_name     varchar(150) NOT NULL,
  events         integer NOT NULL CHECK (events >= 0),
  returns        integer NOT NULL CHECK (returns >= 0),
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_history_clears_application ON history_clears (application_id, seq DESC);
CREATE TRIGGER history_clears_append_only BEFORE UPDATE OR DELETE ON history_clears FOR EACH ROW EXECUTE FUNCTION refuse_change();

ALTER TABLE approval_events
  ADD COLUMN cleared_at       timestamptz,
  ADD COLUMN history_clear_id uuid REFERENCES history_clears (id) ON DELETE RESTRICT,
  ADD CONSTRAINT ck_approval_events_cleared CHECK ((cleared_at IS NULL) = (history_clear_id IS NULL));
CREATE INDEX ix_approval_events_visible ON approval_events (application_id, seq DESC) WHERE cleared_at IS NULL;

-- approval_events stays append-only but for one change: marking a row as cleared, once, with every other column as it was.
CREATE FUNCTION refuse_change_but_clear() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.cleared_at IS NULL AND NEW.cleared_at IS NOT NULL
     AND (to_jsonb(NEW) - 'cleared_at' - 'history_clear_id') = (to_jsonb(OLD) - 'cleared_at' - 'history_clear_id') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END $$;
DROP TRIGGER approval_events_append_only ON approval_events;
CREATE TRIGGER approval_events_append_only BEFORE UPDATE OR DELETE ON approval_events
  FOR EACH ROW EXECUTE FUNCTION refuse_change_but_clear();

-- A return to the candidate is cleared with the rest once it was resubmitted; the open one (what the candidate is correcting)
-- never is. A cleared return is never changed again.
ALTER TABLE application_returns
  ADD COLUMN cleared_at       timestamptz,
  ADD COLUMN history_clear_id uuid REFERENCES history_clears (id) ON DELETE RESTRICT,
  ADD CONSTRAINT ck_application_returns_cleared CHECK ((cleared_at IS NULL) = (history_clear_id IS NULL)),
  ADD CONSTRAINT ck_application_returns_cleared_closed CHECK (cleared_at IS NULL OR resubmitted_at IS NOT NULL);

CREATE FUNCTION keep_cleared_return() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.cleared_at IS NOT NULL THEN
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER application_returns_keep BEFORE UPDATE OR DELETE ON application_returns
  FOR EACH ROW EXECUTE FUNCTION keep_cleared_return();

-- ----------------------------------------------------------------------------------------------------------- batch transfers
-- A student sent back to the Auditor moved to another batch of the same district, by an ADMIN. One row per move, never changed:
-- original_batch_id = the batch the student was first in. Clearing the approval history never touches it.
CREATE TABLE batch_transfers (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq               bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  application_id    uuid NOT NULL REFERENCES applications (id) ON DELETE RESTRICT,
  original_batch_id uuid NOT NULL REFERENCES batches (id) ON DELETE RESTRICT,
  from_batch_id     uuid NOT NULL REFERENCES batches (id) ON DELETE RESTRICT,
  to_batch_id       uuid NOT NULL REFERENCES batches (id) ON DELETE RESTRICT,
  panel_user_id     uuid NOT NULL REFERENCES panel_users (id) ON DELETE RESTRICT,
  actor_name        varchar(150) NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (from_batch_id <> to_batch_id)
);
CREATE INDEX ix_batch_transfers_application ON batch_transfers (application_id, seq);
CREATE TRIGGER batch_transfers_append_only BEFORE UPDATE OR DELETE ON batch_transfers FOR EACH ROW EXECUTE FUNCTION refuse_change();

-- ------------------------------------------------------------------------------------------------------------ messages
-- SUBMIT = a student added to a batch that was already sent (Add Candidates); TRANSFER = a student moved to this batch from
-- from_batch_id; CLEAR = the student's history was cleared. Each is of one student. A student's messages are also sent in
-- order across batches (program/link/outbox.ts).
ALTER TABLE link_outbox
  DROP CONSTRAINT link_outbox_kind_check,
  DROP CONSTRAINT link_outbox_check,
  ADD COLUMN from_batch_id uuid REFERENCES batches (id) ON DELETE RESTRICT,
  ADD CONSTRAINT ck_link_outbox_kind CHECK (kind IN ('BATCH', 'BATCH_UPDATE', 'RESUBMIT', 'UPDATE', 'SUBMIT', 'TRANSFER', 'CLEAR')),
  ADD CONSTRAINT ck_link_outbox_student CHECK ((kind IN ('BATCH', 'BATCH_UPDATE')) = (application_id IS NULL)),
  ADD CONSTRAINT ck_link_outbox_transfer CHECK ((kind = 'TRANSFER') = (from_batch_id IS NOT NULL));
CREATE INDEX ix_link_outbox_student ON link_outbox (application_id, seq) WHERE status <> 'SENT' AND application_id IS NOT NULL;
