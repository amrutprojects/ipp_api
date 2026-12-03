-- The statuses of a follow-up become the list "Follow-up status" of Masters → Dropdown lists (kind FOLLOW_UP_STATUS): the
-- Auditor renames them, switches them on or off, adds and deletes them. A follow-up stores the code of its status, as it did:
-- the four statuses so far keep their codes, so every follow-up already recorded keeps its status and shows its name. A
-- status added in the list gets the code FU1, FU2, … (at most 20 characters, the column's length).

-- Any status of the list may be stored now: the fixed four are no longer the only ones.
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
           WHERE conrelid = 'follow_ups'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE follow_ups DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

-- Whether a status is used (Masters shows it): looked up by status.
CREATE INDEX IF NOT EXISTS ix_follow_ups_status ON follow_ups (status);

-- The four statuses, in their order; not made again when the list has them already (by code or name, also deleted ones).
INSERT INTO program_options (kind, code, name_en, display_order)
SELECT 'FOLLOW_UP_STATUS', s.code, s.name_en, s.display_order
FROM (VALUES ('PENDING', 'Pending follow-up', 10),
             ('CALLED', 'Follow-up call', 20),
             ('SECOND_CALL', 'Second follow-up', 30),
             ('FORM_FILLED', 'Form filled', 40)) AS s (code, name_en, display_order)
WHERE NOT EXISTS (SELECT 1 FROM program_options o
                  WHERE o.kind = 'FOLLOW_UP_STATUS' AND (lower(o.code) = lower(s.code) OR lower(o.name_en) = lower(s.name_en)));
