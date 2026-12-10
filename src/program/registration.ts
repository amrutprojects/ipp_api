import { one, pool, type Db } from '../db/pool';

/*
 * Whether students sign up themselves on the portal (settings.self_registration; no row = open, as it always was). Closed =
 * the centre fills the form for them (panel: New student); students who signed up before still sign in and finish their form.
 */
export const REGISTRATION_KEY = 'self_registration';

export async function registrationOpen(db: Db = pool): Promise<boolean> {
  const row = await one<{ value: { open?: unknown } }>(`SELECT value FROM settings WHERE key = $1`, [REGISTRATION_KEY], db);
  return row?.value?.open !== false;
}

export async function registrationState(db: Db = pool) {
  const row = await one<{ value: { open?: unknown }; updated_at: Date; name: string | null }>(
    `SELECT s.value, s.updated_at, u.name FROM settings s LEFT JOIN panel_users u ON u.id = s.updated_by WHERE s.key = $1`,
    [REGISTRATION_KEY],
    db,
  );
  return { open: row?.value?.open !== false, updated_at: row?.updated_at ?? null, updated_by: row?.name ?? null };
}

export async function setRegistration(db: Db, open: boolean, userId: string): Promise<void> {
  await db.query(
    `INSERT INTO settings (key, value, updated_at, updated_by) VALUES ($1, $2, now(), $3)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`,
    [REGISTRATION_KEY, JSON.stringify({ open }), userId],
  );
}
