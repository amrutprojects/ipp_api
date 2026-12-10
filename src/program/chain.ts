import { one, pool, rows, type Db } from '../db/pool';

/*
 * The officers' approval chain (docs/OFFICER_APPROVALS.md): Auditor → Divisional Officer → COEP → final level → approved.
 * The Super Admin may switch a level off; it is then skipped, both ways. The last level that is on gives the final approval
 * (COEP while the Head Office is off, the Divisional Officer while COEP and the Head Office are off). At least one level stays on.
 * Stage ADMIN (the Super Admin deciding while the Head Office was off) is no longer reached; forms left there stay the Super
 * Admin's to decide.
 * settings.officer_chain; no row = everything on, as it always was.
 */
export interface Chain {
  division: boolean;
  coep: boolean;
  headOffice: boolean;
}
export const CHAIN_KEY = 'officer_chain';
export const ALL_ON: Chain = { division: true, coep: true, headOffice: true };
/* Arbitrary key of the advisory lock of the chain: decisions and new batches hold it shared, a change of the chain exclusive. */
export const CHAIN_LOCK_KEY = 727_274_012;

/* The stages of the database an officer decides at. */
export type OfficerStage = 'DIVISION' | 'COEP' | 'HEAD_OFFICE' | 'ADMIN';

export async function readChain(db: Db = pool): Promise<Chain> {
  const row = await one<{ value: Record<string, unknown> }>(`SELECT value FROM settings WHERE key = $1`, [CHAIN_KEY], db);
  const v = row?.value ?? {};
  return { division: v.division !== false, coep: v.coep !== false, headOffice: v.head_office !== false };
}

/* Reads the chain and holds it as it is until the transaction ends. */
export async function holdChain(db: Db): Promise<Chain> {
  await db.query(`SELECT pg_advisory_xact_lock_shared($1)`, [CHAIN_LOCK_KEY]);
  return readChain(db);
}

/* The officers' stages in order, the ones that are on (none on cannot be saved; the Super Admin then, as a safe fallback). */
export const levelsOn = (c: Chain): OfficerStage[] => {
  const on: OfficerStage[] = [
    ...(c.division ? (['DIVISION'] as const) : []),
    ...(c.coep ? (['COEP'] as const) : []),
    ...(c.headOffice ? (['HEAD_OFFICE'] as const) : []),
  ];
  return on.length ? on : ['ADMIN'];
};

/* Whether at least one officers' level is on (a chain with none is refused). */
export const anyLevelOn = (c: Chain): boolean => c.division || c.coep || c.headOffice;

/* The level whose approval is the final one: the last that is on. */
export const finalLevel = (c: Chain): OfficerStage => levelsOn(c)[levelsOn(c).length - 1];

/* Where a form goes when the Auditor sends it on (a new batch, or approved again after it was sent back). */
export const entryStage = (c: Chain): OfficerStage => levelsOn(c)[0];

const ORDER: Record<OfficerStage, number> = { DIVISION: 1, COEP: 2, HEAD_OFFICE: 3, ADMIN: 3 };

/* The next level that is on after `stage` (null = approved). */
export function nextStage(stage: OfficerStage, c: Chain): OfficerStage | null {
  return levelsOn(c).find((s) => ORDER[s] > ORDER[stage]) ?? null;
}

/* The level before `stage` that is on (null = the Auditor). */
export function previousStage(stage: OfficerStage, c: Chain): OfficerStage | null {
  return [...levelsOn(c)].reverse().find((s) => ORDER[s] < ORDER[stage]) ?? null;
}

/*
 * Tells the centre's panel users that forms of their batches got the final approval: one notification per batch and day,
 * its count growing, unread again for everybody when it grows.
 */
export async function notifyFinalApproved(db: Db, applicationIds: readonly string[], byRole: string): Promise<void> {
  if (!applicationIds.length) return;
  const touched = await rows<{ id: string }>(
    `INSERT INTO panel_notifications AS n (kind, centre_id, batch_id, count, by_role)
     SELECT 'FINAL_APPROVED', b.centre_id, b.id, count(*)::int, $2
       FROM applications p JOIN batches b ON b.id = p.batch_id
      WHERE p.id = ANY($1::uuid[])
      GROUP BY b.centre_id, b.id
     ON CONFLICT (kind, batch_id, day) DO UPDATE
       SET count = n.count + excluded.count, by_role = excluded.by_role, updated_at = now()
     RETURNING n.id`,
    [applicationIds, byRole],
    db,
  );
  if (touched.length)
    await db.query(`DELETE FROM panel_notification_reads WHERE notification_id = ANY($1::uuid[])`, [touched.map((t) => t.id)]);
}
