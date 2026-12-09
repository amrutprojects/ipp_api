import { one, pool, type Db } from '../db/pool';

/*
 * Centre-wise data: a panel user sees and changes only the students and batches of their centres (PanelUser.centres; null =
 * every centre). A student's centre is student_accounts.centre_id; a batch's is batches.centre_id. A student without a
 * centre is seen only by users of every centre. A record of another centre is answered as if it did not exist (404).
 */
export type Centres = readonly string[] | null;

/* `AND <column> = ANY($n)` for a user of some centres (adds the value to params); nothing for a user of every centre. */
export function centreSql(centres: Centres, column: string, params: unknown[]): string {
  if (centres === null) return '';
  return ` AND ${column} = ANY($${params.push([...centres])}::uuid[])`;
}

export const inCentres = (centres: Centres, centreId: string | null | undefined): boolean =>
  centres === null || (!!centreId && centres.includes(centreId));

/* Whether the student (account id) is one the user may see: false also when there is no such student. */
export async function studentInScope(centres: Centres, accountId: string, db: Db = pool): Promise<boolean> {
  const s = await one<{ centre_id: string | null }>(`SELECT centre_id FROM student_accounts WHERE id = $1`, [accountId], db);
  return !!s && inCentres(centres, s.centre_id);
}

/* Whether the student of the application is one the user may see. */
export async function applicationInScope(centres: Centres, applicationId: string, db: Db = pool): Promise<boolean> {
  if (centres === null) return true;
  const s = await one<{ centre_id: string | null }>(
    `SELECT a.centre_id FROM applications p JOIN student_accounts a ON a.id = p.account_id WHERE p.id = $1`,
    [applicationId],
    db,
  );
  return !!s && inCentres(centres, s.centre_id);
}

/* Whether the batch is of one of the user's centres. */
export async function batchInScope(centres: Centres, batchId: string, db: Db = pool): Promise<boolean> {
  if (centres === null) return true;
  const b = await one<{ centre_id: string }>(`SELECT centre_id FROM batches WHERE id = $1`, [batchId], db);
  return !!b && inCentres(centres, b.centre_id);
}
