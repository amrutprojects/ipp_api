import 'dotenv/config';
import { Client } from 'pg';
import { pool, transaction } from '../db/pool';

/*
 * Brings Sarthi's IPP officers into IPP (docs/RUNBOOK_OFFICERS.md): each active Sarthi user whose roles hold an
 * ipp-approvals decision right becomes a panel user of IPP with the matching officer role, the same password (both systems
 * keep bcrypt hashes), every centre, and (Divisional Officers) the same districts, matched by district code, then name.
 * Also Sarthi's Head Office switch. Sarthi is only read. Run without --yes it changes nothing and prints what it would do.
 * A user whose e-mail IPP already has is left as it is (reported).
 *
 *   SARTHI_DB_HOST, SARTHI_DB_PORT, SARTHI_DB_USER, SARTHI_DB_PASSWORD, SARTHI_DB_NAME, SARTHI_DB_SSL (true/false),
 *   SARTHI_DB_SCHEMA (optional: a copy of Sarthi loaded into a schema of its own)
 *   npm run officers:import            dry run
 *   npm run officers:import -- --yes   writes
 */
const ROLE_OF: Record<string, string> = {
  'ipp-approvals.division-officer': 'divisional officer',
  'ipp-approvals.coep': 'coep',
  'ipp-approvals.head-office': 'head officer',
};
const SUPER_ROLES = ['SUPER_ADMIN', 'SUMAGO_SUPER_ADMIN'];

interface SarthiOfficer {
  id: string;
  name: string;
  email: string;
  passwordHash: string;
  isActive: boolean;
  rights: string[];
  districts: { code: string | null; name: string }[];
}

async function main() {
  const write = process.argv.includes('--yes');
  const env = (k: string) => {
    const v = process.env[k];
    if (v === undefined || v === '') throw new Error(`${k} is not set`);
    return v;
  };
  const sarthi = new Client({
    host: env('SARTHI_DB_HOST'),
    port: Number(process.env.SARTHI_DB_PORT ?? 5432),
    user: env('SARTHI_DB_USER'),
    password: process.env.SARTHI_DB_PASSWORD ?? '',
    database: env('SARTHI_DB_NAME'),
    ssl: process.env.SARTHI_DB_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
    /* A copy of Sarthi loaded into a schema of its own (rehearsal on a dump): read from there. */
    options: /^[a-z_][a-z0-9_]*$/.test(process.env.SARTHI_DB_SCHEMA ?? '') ? `-c search_path=${process.env.SARTHI_DB_SCHEMA}` : undefined,
  });
  await sarthi.connect();
  try {
    await sarthi.query('BEGIN TRANSACTION READ ONLY');
    /* An older Sarthi has no officers' districts or switch yet: then none. */
    const has = async (table: string) =>
      !!(await sarthi.query<{ t: string | null }>(`SELECT to_regclass($1) AS t`, [table])).rows[0].t;
    const withDistricts = await has('user_districts');
    const withSwitch = await has('panel_settings');
    const officers = (
      await sarthi.query<SarthiOfficer>(
        `SELECT u.id, u.name, lower(u.email) AS email, u."passwordHash", u."isActive",
                array_agg(DISTINCT p.code) AS rights,
                ${withDistricts
                  ? `coalesce((SELECT jsonb_agg(DISTINCT jsonb_build_object('code', d.code, 'name', d.name))
                            FROM user_districts ud JOIN districts d ON d.id = ud."districtId"
                           WHERE ud."userId" = u.id AND ud."isDelete" = false), '[]'::jsonb)`
                  : `'[]'::jsonb`} AS districts
           FROM users u
           JOIN user_roles ur ON ur."userId" = u.id AND ur."isDelete" = false
           JOIN roles r ON r.id = ur."roleId" AND r."isDelete" = false
           JOIN role_permissions rp ON rp."roleId" = r.id AND rp."isDelete" = false
           JOIN permissions p ON p.id = rp."permissionId" AND p."isDelete" = false AND p.code = ANY($1::varchar[])
          WHERE u."isDelete" = false
            AND NOT EXISTS (SELECT 1 FROM user_roles x JOIN roles y ON y.id = x."roleId"
                             WHERE x."userId" = u.id AND x."isDelete" = false AND y.code = ANY($2::varchar[]))
          GROUP BY u.id ORDER BY lower(u.name)`,
        [Object.keys(ROLE_OF), SUPER_ROLES],
      )
    ).rows;
    const [switchRow] = !withSwitch ? [] : (
      await sarthi.query<{ value: { enabled?: unknown } }>(
        `SELECT value FROM panel_settings WHERE key = 'ipp.head_office_approval'`,
      )
    ).rows;
    await sarthi.query('COMMIT');
    const headOffice = switchRow?.value?.enabled !== false;

    const report = await transaction(async (db) => {
      const lines: string[] = [];
      const roles = new Map(
        (await db.query<{ id: string; name: string }>(`SELECT id, lower(name) AS name FROM roles WHERE deleted_at IS NULL`)).rows.map(
          (r) => [r.name, r.id],
        ),
      );
      const districts = (await db.query<{ id: string; code: string | null; name: string }>(
        `SELECT id, lower(code) AS code, lower(name) AS name FROM districts WHERE deleted_at IS NULL`,
      )).rows;
      for (const o of officers) {
        const wanted = [...new Set(o.rights.map((r) => ROLE_OF[r]))].sort();
        /* One role per user in IPP: a user of more than one level gets a combined role (made once, changeable later). */
        const display = wanted.map((w) => (w === 'coep' ? 'COEP' : w.replace(/\b\w/g, (c) => c.toUpperCase()))).join(' + ');
        const roleName = display.toLowerCase();
        let roleId = roles.get(roleName);
        if (!roleId) {
          const made = await db.query<{ id: string }>(
            `INSERT INTO roles (name, description) VALUES ($1, 'Officer of more than one level (imported from Sarthi)') RETURNING id`,
            [display],
          );
          roleId = made.rows[0].id;
          const perms = ['officer.view', ...wanted.map((w) => ({ 'divisional officer': 'officer.division', coep: 'officer.coep', 'head officer': 'officer.head_office' })[w]!)];
          await db.query(`INSERT INTO role_permissions (role_id, permission) SELECT $1, unnest($2::text[])`, [roleId, perms]);
          roles.set(roleName, roleId);
          lines.push(`role made: ${wanted.join(' + ')}`);
        }
        const exists = await db.query(`SELECT 1 FROM panel_users WHERE lower(email) = $1 AND deleted_at IS NULL`, [o.email]);
        if (exists.rowCount) {
          lines.push(`SKIPPED (e-mail already in IPP): ${o.name} <${o.email}>`);
          continue;
        }
        const base = o.email.split('@')[0].toLowerCase().replace(/[^a-z0-9._-]/g, '').padEnd(3, '0').slice(0, 55);
        const taken = new Set(
          (await db.query<{ username: string }>(`SELECT username FROM panel_users WHERE username LIKE $1`, [`${base}%`])).rows.map((r) => r.username),
        );
        let username = base;
        for (let i = 2; taken.has(username); i++) username = `${base}-${i}`;
        const user = (
          await db.query<{ id: string }>(
            `INSERT INTO panel_users (name, username, email, password_hash, role_id, all_centres, is_active)
             VALUES ($1, $2, $3, $4, $5, true, $6) RETURNING id`,
            [o.name, username, o.email, o.passwordHash, roleId, o.isActive],
          )
        ).rows[0];
        const matched: string[] = [];
        const missing: string[] = [];
        for (const d of o.districts) {
          const hit =
            districts.find((x) => d.code && x.code === d.code.toLowerCase()) ?? districts.find((x) => x.name === d.name.toLowerCase());
          if (hit) matched.push(hit.id);
          else missing.push(d.name);
        }
        if (matched.length)
          await db.query(
            `INSERT INTO panel_user_districts (user_id, district_id) SELECT $1, unnest($2::uuid[]) ON CONFLICT DO NOTHING`,
            [user.id, [...new Set(matched)]],
          );
        lines.push(
          `${o.isActive ? 'added' : 'added (inactive)'}: ${o.name} <${o.email}> as ${username}, ${wanted.join(' + ')}` +
            (o.districts.length ? `, districts ${matched.length}/${o.districts.length}` : '') +
            (missing.length ? ` — NOT FOUND in IPP: ${missing.join(', ')}` : ''),
        );
      }
      await db.query(
        `UPDATE settings SET value = jsonb_set(value, '{head_office}', to_jsonb($1::boolean)), updated_at = now() WHERE key = 'officer_chain'`,
        [headOffice],
      );
      lines.push(`Head Office approval: ${headOffice ? 'on' : 'off'} (as in Sarthi)`);
      if (!write) throw Object.assign(new Error('dry run'), { lines });
      return lines;
    }).catch((err: Error & { lines?: string[] }) => {
      if (err.lines) return err.lines;
      throw err;
    });
    console.log(`${officers.length} officer(s) in Sarthi\n${report.join('\n')}`);
    console.log(write ? '\nWritten.' : '\nDry run: nothing was changed. Run again with --yes to write.');
  } finally {
    await sarthi.end();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
