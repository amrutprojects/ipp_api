import { one, type Db } from '../db/pool';

/*
 * A username nobody has yet, made from the e-mail's name as migration 0017 made them (letters, digits, dot, dash and
 * underscore; -2, -3, … when taken). For users added by the seed and the legacy import; the panel asks for one.
 */
export async function freeUsername(db: Db, email: string): Promise<string> {
  const base =
    email
      .split('@')[0]!
      .toLowerCase()
      .replace(/[^a-z0-9._-]/g, '')
      .slice(0, 50) || 'user';
  const name = base.length >= 3 ? base : `${base}-user`;
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? name : `${name}-${n}`;
    if (!(await one(`SELECT 1 FROM panel_users WHERE username = $1 AND deleted_at IS NULL`, [candidate], db))) return candidate;
  }
}

/* The Super Admin's role (migration 0017 makes it; made again on a database that was emptied). */
export async function superRoleId(db: Db): Promise<string> {
  const found = await one<{ id: string }>(`SELECT id FROM roles WHERE is_super`, [], db);
  if (found) return found.id;
  return (await one<{ id: string }>(
    `INSERT INTO roles (name, description, is_super)
     VALUES ('Super Admin', 'Every permission and every centre; manages users and roles.', true)
     ON CONFLICT (is_super) WHERE is_super DO UPDATE SET is_super = true RETURNING id`,
    [],
    db,
  ))!.id;
}

/* The Viewer role: everything to see, nothing to change (migration 0017's); made when there is none. */
export async function viewerRoleId(db: Db): Promise<string> {
  const found = await one<{ id: string }>(`SELECT id FROM roles WHERE lower(name) = 'viewer' AND deleted_at IS NULL`, [], db);
  if (found) return found.id;
  const made = (await one<{ id: string }>(
    `INSERT INTO roles (name, description) VALUES ('Viewer', 'Sees and downloads everything; changes nothing.') RETURNING id`,
    [],
    db,
  ))!;
  await db.query(
    `INSERT INTO role_permissions (role_id, permission) SELECT $1, x FROM unnest($2::text[]) AS x`,
    [
      made.id,
      [
        'dashboard.view',
        'students.view',
        'students.export',
        'documents.view',
        'followups.view',
        'final_approved.view',
        'batches.view',
        'batches.export',
        'settings.view',
        'technologies.view',
        'masters.view',
        'centres.view',
        'link.view',
        'cms.view',
      ],
    ],
  );
  return made.id;
}
