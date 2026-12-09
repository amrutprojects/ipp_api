-- Super Admin, roles made in the panel, and centre-wise data (docs/RBAC_CENTRES_PLAN.md).
--
-- A panel user has one role. One role is the Super Admin's (is_super): every permission, every centre, never changed or
-- deleted. Every other role is made in the panel with the permissions of the catalogue (src/program/permissions.ts). A user
-- can have grants and denials of their own (a denial wins), and belongs to one or more centres, or to all of them. A student
-- belongs to one centre (student_accounts.centre_id), which follows the form's Center Name. Settings and the technologies a
-- centre offers are per centre. The tables they replace (settings rows of these keys, districts.batch_size,
-- district_technologies) are kept as they are and no longer read.

-- ------------------------------------------------------------------------------------------------------------------ roles

CREATE TABLE roles (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        varchar(80) NOT NULL,
  description varchar(300),
  is_super    boolean NOT NULL DEFAULT false,
  is_active   boolean NOT NULL DEFAULT true,
  created_by  uuid REFERENCES panel_users (id) ON DELETE SET NULL,
  updated_by  uuid REFERENCES panel_users (id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz,
  CHECK (deleted_at IS NULL OR NOT is_active),
  -- The Super Admin's role is always there and on.
  CHECK (NOT is_super OR (is_active AND deleted_at IS NULL))
);
CREATE UNIQUE INDEX uq_roles_name ON roles (lower(name)) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX uq_roles_super ON roles (is_super) WHERE is_super;
CREATE TRIGGER roles_updated_at BEFORE UPDATE ON roles FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- What a role may do: keys of the catalogue (module.action). The Super Admin's role has no rows: it may do everything.
CREATE TABLE role_permissions (
  role_id    uuid NOT NULL REFERENCES roles (id) ON DELETE CASCADE,
  permission varchar(60) NOT NULL CHECK (permission ~ '^[a-z_]+\.[a-z_]+$'),
  PRIMARY KEY (role_id, permission)
);

INSERT INTO roles (name, description, is_super)
VALUES ('Super Admin', 'Every permission and every centre; manages users and roles.', true);

-- Today's VIEWERs: everything to see and download, nothing to change.
INSERT INTO roles (name, description)
SELECT 'Viewer', 'Sees and downloads everything; changes nothing.'
WHERE EXISTS (SELECT 1 FROM panel_users WHERE role = 'VIEWER');
INSERT INTO role_permissions (role_id, permission)
SELECT r.id, p.key
FROM roles r
CROSS JOIN (VALUES ('dashboard.view'), ('students.view'), ('students.export'), ('documents.view'), ('followups.view'),
                   ('batches.view'), ('batches.export'), ('settings.view'), ('technologies.view'), ('masters.view'),
                   ('centres.view'), ('link.view'), ('cms.view')) AS p (key)
WHERE lower(r.name) = 'viewer' AND r.deleted_at IS NULL;

-- ------------------------------------------------------------------------------------------------------------ panel users

ALTER TABLE panel_users
  ADD COLUMN role_id     uuid REFERENCES roles (id) ON DELETE RESTRICT,
  ADD COLUMN username    varchar(60),
  ADD COLUMN mobile      varchar(10) CHECK (mobile ~ '^[6-9][0-9]{9}$'),
  ADD COLUMN all_centres boolean NOT NULL DEFAULT false;

UPDATE panel_users u SET role_id = r.id, all_centres = true
FROM roles r WHERE u.role = 'ADMIN' AND r.is_super;
UPDATE panel_users u SET role_id = r.id, all_centres = true
FROM roles r WHERE u.role = 'VIEWER' AND lower(r.name) = 'viewer' AND r.deleted_at IS NULL;

-- A username for every user: the e-mail's name, made unique with -2, -3, …
WITH base AS (
  SELECT id, coalesce(nullif(left(regexp_replace(lower(split_part(email, '@', 1)), '[^a-z0-9._-]', '', 'g'), 50), ''), 'user')
           AS name
  FROM panel_users
), numbered AS (
  SELECT id, name, row_number() OVER (PARTITION BY name ORDER BY id) AS n FROM base
)
UPDATE panel_users u SET username = CASE WHEN n.n = 1 THEN n.name ELSE n.name || '-' || n.n END
FROM numbered n WHERE n.id = u.id;

ALTER TABLE panel_users
  ALTER COLUMN role_id SET NOT NULL,
  ALTER COLUMN username SET NOT NULL,
  ADD CONSTRAINT panel_users_username_format CHECK (username ~ '^[a-z0-9._-]{3,60}$'),
  DROP COLUMN role;
CREATE UNIQUE INDEX uq_panel_users_username ON panel_users (username) WHERE deleted_at IS NULL;
CREATE INDEX ix_panel_users_role ON panel_users (role_id);

-- One user's own grants (allowed) and denials (not allowed), over the role's permissions.
CREATE TABLE user_permissions (
  user_id    uuid NOT NULL REFERENCES panel_users (id) ON DELETE CASCADE,
  permission varchar(60) NOT NULL CHECK (permission ~ '^[a-z_]+\.[a-z_]+$'),
  allowed    boolean NOT NULL,
  PRIMARY KEY (user_id, permission)
);

-- The centres of a user (unless all_centres).
CREATE TABLE panel_user_centres (
  user_id    uuid NOT NULL REFERENCES panel_users (id) ON DELETE CASCADE,
  centre_id  uuid NOT NULL REFERENCES centres (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, centre_id)
);
CREATE INDEX ix_panel_user_centres_centre ON panel_user_centres (centre_id);

-- --------------------------------------------------------------------------------------------------------------- students

-- The student's centre: the one every access check uses. It follows the form's Center Name.
ALTER TABLE student_accounts ADD COLUMN centre_id uuid REFERENCES centres (id) ON DELETE RESTRICT;
CREATE INDEX ix_student_accounts_centre ON student_accounts (centre_id);
UPDATE student_accounts s SET centre_id = a.centre_id
FROM applications a WHERE a.account_id = s.id AND a.centre_id IS NOT NULL;

-- Whoever saves the form (the student, the panel, an import), a Center Name chosen in it becomes the student's centre. A
-- form without one leaves the student's centre as it is.
CREATE FUNCTION follow_form_centre() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.centre_id IS NOT NULL THEN
    UPDATE student_accounts SET centre_id = NEW.centre_id
    WHERE id = NEW.account_id AND centre_id IS DISTINCT FROM NEW.centre_id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER applications_follow_centre AFTER INSERT OR UPDATE OF data ON applications
FOR EACH ROW EXECUTE FUNCTION follow_form_centre();

-- ------------------------------------------------------------------------------------------------- settings of a centre

CREATE TABLE centre_settings (
  centre_id  uuid NOT NULL REFERENCES centres (id) ON DELETE CASCADE,
  key        varchar(20) NOT NULL CHECK (key IN ('batch', 'support', 'welcome', 'help', 'rejection')),
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES panel_users (id) ON DELETE SET NULL,
  PRIMARY KEY (centre_id, key)
);

-- Today's settings become every centre's.
INSERT INTO centre_settings (centre_id, key, value, updated_at, updated_by)
SELECT c.id, s.key, s.value, s.updated_at, s.updated_by
FROM centres c CROSS JOIN settings s
WHERE s.key IN ('support', 'welcome', 'help', 'rejection') AND c.deleted_at IS NULL;
-- The batch size: the district's own, else the default saved.
INSERT INTO centre_settings (centre_id, key, value)
SELECT c.id, 'batch', jsonb_build_object('size', coalesce(d.batch_size, (s.value ->> 'size')::int))
FROM centres c
JOIN districts d ON d.id = c.district_id
LEFT JOIN settings s ON s.key = 'batch'
WHERE c.deleted_at IS NULL AND coalesce(d.batch_size, (s.value ->> 'size')::int) IS NOT NULL;

-- ------------------------------------------------------------------------------------------- technologies of a centre

CREATE TABLE centre_technologies (
  centre_id uuid NOT NULL REFERENCES centres (id) ON DELETE CASCADE,
  option_id uuid NOT NULL REFERENCES program_options (id) ON DELETE CASCADE,
  PRIMARY KEY (centre_id, option_id)
);
CREATE INDEX ix_centre_technologies_option ON centre_technologies (option_id);

-- Each centre offers what its district offered.
INSERT INTO centre_technologies (centre_id, option_id)
SELECT c.id, t.option_id FROM centres c JOIN district_technologies t ON t.district_id = c.district_id
WHERE c.deleted_at IS NULL;
