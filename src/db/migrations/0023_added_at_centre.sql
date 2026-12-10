-- A student account the centre made (New student, POST /manage/applicants/new) rather than the student online. Student
-- tracking counts the accounts without a form apart: "Signed up online – …" are the students to call in, "Added at the
-- centre – form not started" are the centre's own. The accounts made so far are those of the audit log's
-- edp.account.create_at_centre.
ALTER TABLE student_accounts ADD COLUMN added_at_centre boolean NOT NULL DEFAULT false;

UPDATE student_accounts a SET added_at_centre = true
WHERE EXISTS (
  SELECT 1 FROM audit_logs l
  WHERE l.action = 'edp.account.create_at_centre' AND l.resource = 'student_account' AND l.resource_id = a.id::text
);
