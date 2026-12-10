-- The centre fills the students' forms (panel: New student, permission students.create). A role that already edits students'
-- forms gets it, so the centres' Auditors can do it on the day this goes live; the Super Admin can take it away like any other
-- right. Only rows added: nothing existing changes.
INSERT INTO role_permissions (role_id, permission)
SELECT rp.role_id, 'students.create'
FROM role_permissions rp JOIN roles r ON r.id = rp.role_id AND r.deleted_at IS NULL AND NOT r.is_super
WHERE rp.permission = 'students.edit'
ON CONFLICT DO NOTHING;
