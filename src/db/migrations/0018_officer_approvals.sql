-- The officers' approval chain in IPP (docs/OFFICER_APPROVALS.md): Divisional Officer → COEP → Head Office / Super Admin.
--
-- Only new things: one table, one setting and three roles. No column of an existing table changes and no existing row is
-- changed or removed: the forms keep their stage (applications.approval_stage) and their history (approval_events, the
-- officers' decisions made in Sarthi included), as they are.

-- The districts of a Divisional Officer: they decide the forms of batches of these districts.
CREATE TABLE panel_user_districts (
  user_id     uuid NOT NULL REFERENCES panel_users (id) ON DELETE CASCADE,
  district_id uuid NOT NULL REFERENCES districts (id) ON DELETE RESTRICT,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, district_id)
);
CREATE INDEX ix_panel_user_districts_district ON panel_user_districts (district_id);

-- The officers' levels that are on (docs/OFFICER_APPROVALS.md, "Approval chain"): a level that is off is skipped. The Auditor and
-- the final level are never skipped (head_office off = the Super Admin gives the final approval). All on, as today.
INSERT INTO settings (key, value) VALUES ('officer_chain', '{"division": true, "coep": true, "head_office": true}'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- Students sign up themselves on the portal while this is on; off = the centre fills the form (panel: New student). On, as today.
INSERT INTO settings (key, value) VALUES ('self_registration', '{"open": true}'::jsonb) ON CONFLICT (key) DO NOTHING;

-- The officers' roles, as in Sarthi: to see the officers' screens and decide at their level. The Super Admin can change them
-- like any other role. A role of the same name that is already there is left as it is.
INSERT INTO roles (name, description)
SELECT r.name, r.description
FROM (VALUES ('Divisional Officer', 'Approves or rejects the forms of the batches of their districts (first officer level).'),
             ('COEP', 'Approves or rejects the forms the Divisional Officers approved (second officer level).'),
             ('Head Officer', 'Final approval of the forms COEP approved, while Head Office approval is on.')) AS r (name, description)
WHERE NOT EXISTS (SELECT 1 FROM roles x WHERE lower(x.name) = lower(r.name) AND x.deleted_at IS NULL);

INSERT INTO role_permissions (role_id, permission)
SELECT x.id, p.permission
FROM roles x
JOIN (VALUES ('divisional officer', 'officer.view'), ('divisional officer', 'officer.division'),
             ('coep', 'officer.view'), ('coep', 'officer.coep'),
             ('head officer', 'officer.view'), ('head officer', 'officer.head_office')) AS p (role, permission)
  ON lower(x.name) = p.role
WHERE x.deleted_at IS NULL AND NOT x.is_super
  AND NOT EXISTS (SELECT 1 FROM role_permissions rp WHERE rp.role_id = x.id)
ON CONFLICT DO NOTHING;

-- What the centre's panel users are told: a batch's forms got their final approval. One row per batch and day (the count
-- grows during the day); read per user.
CREATE TABLE panel_notifications (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind       varchar(30) NOT NULL CHECK (kind IN ('FINAL_APPROVED')),
  centre_id  uuid NOT NULL REFERENCES centres (id) ON DELETE CASCADE,
  batch_id   uuid REFERENCES batches (id) ON DELETE CASCADE,
  day        date NOT NULL DEFAULT current_date,
  count      integer NOT NULL DEFAULT 0 CHECK (count >= 0),
  by_role    varchar(60),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ux_panel_notifications_batch_day ON panel_notifications (kind, batch_id, day);
CREATE INDEX ix_panel_notifications_centre ON panel_notifications (centre_id, updated_at DESC);

CREATE TABLE panel_notification_reads (
  notification_id uuid NOT NULL REFERENCES panel_notifications (id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES panel_users (id) ON DELETE CASCADE,
  read_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (notification_id, user_id)
);
