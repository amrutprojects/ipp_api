-- Students register at their centre (panel: New student): the portal's own sign-up and every "Register" button are off.
-- Only the self_registration setting row made by 0018 changes; the Super Admin can open it again (Settings → Student
-- self-registration).
UPDATE settings SET value = '{"open": false}'::jsonb, updated_at = now() WHERE key = 'self_registration';
