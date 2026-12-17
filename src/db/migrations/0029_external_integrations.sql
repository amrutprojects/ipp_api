-- External Integration (Super Admin → External Integration, docs/EXTERNAL_INTEGRATION.md): the external applications (LMS Lite)
-- a panel user opens from the panel's top bar with one click, signed in without typing their credentials there. IPP's API
-- asks the application for a one-time sign-in link (LMS Lite's Staff Sign-in Link API, POST /api/auth/login-link) and the
-- browser goes to it.
--
-- One row per panel user and application: its name (the button's label), its https:// address, the user's e-mail there and
-- their password there, encrypted with AES-256-GCM under the Aadhaar data key (iv | tag | ciphertext, lib/secrets.ts; never
-- stored or logged in clear, never sent to the browser), and whether it is on. Students are not panel users and never have one.
-- A user may have several applications, each name once (in any case).
--
-- A new, empty table: no row of any other table is added, changed or deleted.
CREATE TABLE external_integrations (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  panel_user_id      uuid NOT NULL REFERENCES panel_users (id) ON DELETE CASCADE,
  application_name   varchar(60) NOT NULL CHECK (length(btrim(application_name)) >= 2),
  application_url    varchar(500) NOT NULL CHECK (application_url ~ '^https://'),
  external_username  varchar(254) NOT NULL CHECK (length(btrim(external_username)) >= 3),
  password_encrypted bytea NOT NULL,
  is_active          boolean NOT NULL DEFAULT true,
  created_by         uuid REFERENCES panel_users (id) ON DELETE SET NULL,
  updated_by         uuid REFERENCES panel_users (id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_external_integrations_user_app ON external_integrations (panel_user_id, lower(application_name));
CREATE TRIGGER external_integrations_updated_at BEFORE UPDATE ON external_integrations
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE external_integrations IS 'External applications a panel user opens signed in (LMS Lite login link); Super Admin only.';
COMMENT ON COLUMN external_integrations.password_encrypted IS
  'The user''s password in the application: AES-256-GCM under AADHAAR_DATA_KEY, iv(12) | tag(16) | ciphertext.';
