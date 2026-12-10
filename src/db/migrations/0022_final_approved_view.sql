-- Who sees the final approval is a permission of the role: "Final approved candidates: View" (final_approved.view,
-- program/final-view.ts). Without it a final approved student shows as still with the last officer, and the bell tells
-- nothing. Every role there is today keeps seeing it, as before; the Super Admin takes it from the role (a centre's login, or
-- its auditor's) that should not. The Super Admin's role has no rows: it may do everything.
INSERT INTO role_permissions (role_id, permission)
SELECT r.id, 'final_approved.view' FROM roles r
WHERE NOT r.is_super AND r.deleted_at IS NULL
ON CONFLICT DO NOTHING;
