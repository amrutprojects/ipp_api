import { hashPassword } from '../../lib/passwords';
import { one, rows, transaction, type Db } from '../pool';
import data from './fresh-data.json';

/*
 * A fresh start (npm run db:fresh): empties every table but the migrations' record, then fills what the Super Admin sets up:
 *   masters   states, districts, talukas, the lists (castes, education, technologies …), documents, form fields, centres
 *             and their technologies
 *   settings  the programme's (batch size, approval chain, self-registration, help, welcome …) and each centre's
 *   roles     Super Admin, Centre Auditor, Divisional Officer, COEP, Head Officer, with their permissions
 *   CMS       the website (landing page, courses, FAQs); logos and favicon are uploaded again in CMS
 *   users     one login per role (below), all with the password given in SEED_PASSWORD
 * The rows of fresh-data.json keep their ids, so what refers to them (a centre's technologies, a role's permissions) stays
 * right. Uploaded documents in storage are not deleted: they are no longer referred to.
 */

type Row = Record<string, unknown>;

/* The tables filled from fresh-data.json, in the order their references need. */
const TABLES = [
  'states',
  'districts',
  'talukas',
  'program_options',
  'program_documents',
  'program_fields',
  'centres',
  'centre_technologies',
  'centre_settings',
  'settings',
  'roles',
  'role_permissions',
  'cms_documents',
  'cms_courses',
  'cms_faqs',
] as const;

/* The logins made, one per role. Their names and emails are changed under Users afterwards. */
export const FRESH_USERS = [
  { username: 'superadmin', name: 'Super Admin', email: 'superadmin@ipp.local', role: 'Super Admin', allCentres: true },
  {
    username: 'centre.smg01',
    name: 'Centre Auditor SMG-01',
    email: 'centre.smg01@ipp.local',
    role: 'Centre Auditor',
    centres: ['SMG-01'],
  },
  {
    username: 'divisional.officer',
    name: 'Divisional Officer',
    email: 'divisional.officer@ipp.local',
    role: 'Divisional Officer',
    allCentres: true,
    districts: ['Dhule', 'Jalgaon', 'Nashik', 'Pune'],
  },
  {
    username: 'coep',
    name: 'COEP',
    email: 'coep@ipp.local',
    role: 'COEP',
    allCentres: true,
    districts: ['Ahilyanagar', 'Nashik'],
  },
  { username: 'head.officer', name: 'Head Officer', email: 'head.officer@ipp.local', role: 'Head Officer', allCentres: true },
] as const satisfies readonly {
  username: string;
  name: string;
  email: string;
  role: string;
  allCentres?: boolean;
  centres?: readonly string[];
  districts?: readonly string[];
}[];

/* What a fresh start removes: the rows of every table but the migrations' record. */
export async function whatIsThere(db?: Db): Promise<Record<string, number>> {
  const tables = await rows<{ name: string }>(
    `SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations' ORDER BY 1`,
    [],
    db,
  );
  const out: Record<string, number> = {};
  for (const t of tables) {
    const r = await one<{ n: string }>(`SELECT count(*)::text AS n FROM "${t.name}"`, [], db);
    if (Number(r!.n)) out[t.name] = Number(r!.n);
  }
  return out;
}

async function wipe(db: Db): Promise<void> {
  const tables = await rows<{ name: string }>(
    `SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations'`,
    [],
    db,
  );
  await db.query(`TRUNCATE ${tables.map((t) => `"${t.name}"`).join(', ')} RESTART IDENTITY CASCADE`);
  /* Also the counters no table owns: registration (IPP-000001) and batch codes (IPP-B-0001). */
  const seqs = await rows<{ name: string }>(`SELECT sequencename AS name FROM pg_sequences WHERE schemaname = 'public'`, [], db);
  for (const s of seqs) await db.query(`ALTER SEQUENCE "${s.name}" RESTART`);
}

async function insertAll(db: Db, table: string, list: Row[]): Promise<number> {
  if (!list.length) return 0;
  const cols = await rows<{ name: string; type: string }>(
    `SELECT column_name AS name, data_type AS type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`,
    [table],
    db,
  );
  const type = new Map(cols.map((c) => [c.name, c.type]));
  for (const row of list) {
    const keys = Object.keys(row).filter((k) => type.has(k));
    const values = keys.map((k) => {
      const v = row[k];
      return v !== null && typeof v === 'object' && /json/.test(type.get(k)!) ? JSON.stringify(v) : v;
    });
    await db.query(
      `INSERT INTO "${table}" (${keys.map((k) => `"${k}"`).join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`,
      values,
    );
  }
  return list.length;
}

async function users(db: Db, password: string): Promise<number> {
  const hash = await hashPassword(password);
  for (const u of FRESH_USERS) {
    const role = await one<{ id: string }>(`SELECT id FROM roles WHERE name = $1`, [u.role], db);
    if (!role) throw new Error(`fresh-data.json has no role "${u.role}"`);
    const made = await one<{ id: string }>(
      `INSERT INTO panel_users (name, username, email, password_hash, role_id, all_centres) VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [u.name, u.username, u.email, hash, role.id, 'allCentres' in u ? u.allCentres : false],
      db,
    );
    for (const code of 'centres' in u ? u.centres : [])
      await db.query(`INSERT INTO panel_user_centres (user_id, centre_id) SELECT $1, id FROM centres WHERE code = $2`, [
        made!.id,
        code,
      ]);
    for (const name of 'districts' in u ? u.districts : [])
      await db.query(`INSERT INTO panel_user_districts (user_id, district_id) SELECT $1, id FROM districts WHERE name = $2`, [
        made!.id,
        name,
      ]);
  }
  return FRESH_USERS.length;
}

/* Empties the database and fills it again; one transaction, so a failure leaves it as it was. Rows added, by table. */
export async function freshStart(password: string): Promise<Record<string, number>> {
  return transaction(async (db) => {
    await wipe(db);
    const added: Record<string, number> = {};
    const all = data as unknown as Record<(typeof TABLES)[number], Row[]>;
    for (const t of TABLES) added[t] = await insertAll(db, t, all[t] ?? []);
    added.panel_users = await users(db, password);
    return added;
  });
}
