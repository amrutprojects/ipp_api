-- =====================================================================================================================
-- Give every existing student without a centre the centre SMG-01 (or the one passed as centre_code).
--
-- Run with psql (it uses psql variables and \if). By default this is a DRY RUN: it shows what would change and then
-- rolls back. Pass -v apply=true to save the changes.
--
--   Dry run: psql -h <host> -U <user> -d <db> -v ON_ERROR_STOP=1 -f assign_existing_students_to_centre.sql
--   Apply:   psql -h <host> -U <user> -d <db> -v ON_ERROR_STOP=1 -v apply=true -f assign_existing_students_to_centre.sql
--   Another centre: add -v centre_code=SMG-02
--
-- What it does, in ONE transaction (all or nothing):
--   1. The form of every student whose form names no centre gets centre_code as its Center Name
--      (applications.data.centre_id).
--   2. Once the new release is deployed (student_accounts.centre_id exists), the student's account centre is set too.
--      This includes students with no form yet. Students that already have a centre keep it.
--   3. Students already in a batch (not yet finally approved) get an UPDATE message for Sarthi, so Sarthi learns the centre.
--   4. It writes one audit record (edp.centres.assign, by SYSTEM).
-- Safe to run again: a second run changes nothing. It works before and after migration 0017 (the new release).
-- Take a backup first (pg_dump).
-- =====================================================================================================================

\set ON_ERROR_STOP on
\if :{?centre_code}
\else
  \set centre_code 'SMG-01'
\endif
\if :{?apply}
\else
  \set apply false
\endif

BEGIN;

-- ---------------------------------------------------------------------------------------------------------- the centre
SELECT id AS centre_id, code AS centre_code_found, name AS centre_name
FROM centres WHERE upper(code) = upper(:'centre_code') AND deleted_at IS NULL \gset
\if :{?centre_id}
  \echo 'Centre:' :centre_code_found '-' :centre_name
\else
  \echo 'ERROR: no centre with code' :centre_code '- nothing changed.'
  ROLLBACK;
  \quit
\endif

-- Whether the new release (migration 0017: the student's own centre) is already in place.
SELECT EXISTS (
  SELECT 1 FROM information_schema.columns
  WHERE table_schema = current_schema() AND table_name = 'student_accounts' AND column_name = 'centre_id'
) AS has_account_centre \gset

-- ------------------------------------------------------------------------------------------- the forms that change
-- Forms that name no centre, of students that are not deleted (and, after the release, have no centre of their own).
CREATE TEMP TABLE target_forms ON COMMIT DROP AS
SELECT p.id, p.batch_id, p.approval_stage
FROM applications p
JOIN student_accounts s ON s.id = p.account_id
WHERE p.deleted_at IS NULL AND s.deleted_at IS NULL AND p.centre_id IS NULL
\if :has_account_centre
  AND s.centre_id IS NULL
\endif
;

\echo
\echo '--- Before ---'
SELECT count(*) AS students FROM student_accounts WHERE deleted_at IS NULL;
SELECT coalesce(c.code, '(no centre)') AS form_centre, count(*) AS forms
FROM applications p LEFT JOIN centres c ON c.id = p.centre_id
WHERE p.deleted_at IS NULL GROUP BY 1 ORDER BY 1;
SELECT count(*) AS forms_to_update,
       count(*) FILTER (WHERE batch_id IS NOT NULL AND approval_stage IS DISTINCT FROM 'APPROVED') AS sarthi_update_messages
FROM target_forms;

-- ------------------------------------------------------------------------------------------------------- the changes
-- The batches of these students are locked first, as the application does before it queues a Sarthi message.
SELECT count(*) AS batches_locked
FROM (SELECT 1 FROM batches WHERE id IN (SELECT batch_id FROM target_forms WHERE batch_id IS NOT NULL) ORDER BY id FOR NO KEY UPDATE) x;

-- 1. The form's Center Name. After the release, a trigger copies it to the student's account.
UPDATE applications p
SET data = jsonb_set(coalesce(p.data, '{}'::jsonb), '{centre_id}', to_jsonb(:'centre_id'::text))
FROM target_forms t WHERE p.id = t.id;

-- 2. After the release: the account centre of every student still without one (also those with no form yet).
\if :has_account_centre
UPDATE student_accounts SET centre_id = :'centre_id'::uuid WHERE centre_id IS NULL AND deleted_at IS NULL;
\else
\echo 'Note: the new release is not deployed yet: only the forms are updated. Migration 0017 will copy each form''s'
\echo '      centre to the student. Run this script again after the release for students who have no form.'
\endif

-- 3. Sarthi: an UPDATE message for each student in a batch, not yet finally approved.
INSERT INTO link_outbox (kind, batch_id, application_id)
SELECT 'UPDATE', batch_id, id FROM target_forms
WHERE batch_id IS NOT NULL AND approval_stage IS DISTINCT FROM 'APPROVED'
ORDER BY id;

-- 4. Audit (only when something changed).
INSERT INTO audit_logs (action, resource, resource_id, actor_kind, details)
SELECT 'edp.centres.assign', 'centre', :'centre_id', 'SYSTEM',
       jsonb_build_object('forms', (SELECT count(*) FROM target_forms), 'by', 'sql script')
WHERE EXISTS (SELECT 1 FROM target_forms);

-- ------------------------------------------------------------------------------------------------------------- after
\echo
\echo '--- After ---'
SELECT coalesce(c.code, '(no centre)') AS form_centre, count(*) AS forms
FROM applications p LEFT JOIN centres c ON c.id = p.centre_id
WHERE p.deleted_at IS NULL GROUP BY 1 ORDER BY 1;
\if :has_account_centre
SELECT coalesce(c.code, '(no centre)') AS student_centre, count(*) AS students
FROM student_accounts s LEFT JOIN centres c ON c.id = s.centre_id
WHERE s.deleted_at IS NULL GROUP BY 1 ORDER BY 1;
\endif

\if :apply
  COMMIT;
  \echo 'APPLIED: the changes are saved.'
\else
  ROLLBACK;
  \echo 'DRY RUN: nothing was saved. Run again with -v apply=true to apply.'
\endif
