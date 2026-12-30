import { DatabaseError } from 'pg';
import { AppError } from '../http/errors';
import type { Db } from './pool';

/*
 * Changing rows the database keeps from being changed (append-only tables), for the two features the user approved it for: the
 * approval date edit (modules/officer/approval-dates.service.ts) and Dissolve approved batch
 * (modules/panel/approved-dissolve.service.ts). Nothing else may use it.
 */

/* A trigger that keeps a table as it is: [table, trigger]. */
export type Rule = readonly [table: string, trigger: string];

/*
 * Locks the tables against other writers (reading goes on) until the transaction ends. The locks are asked for without
 * waiting: waiting for one while holding another could deadlock with an officer's decision, and would hold up every writer
 * behind it. Taken already = an error whenFree() tries again after.
 */
export async function lockTables(db: Db, rules: readonly Rule[]): Promise<void> {
  if (rules.length) await db.query(`LOCK TABLE ${rules.map(([table]) => table).join(', ')} IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
}

/*
 * Runs `work` with these triggers off. Switching a trigger is part of the transaction: only this transaction sees it off, and
 * an error or a crash leaves it on. The database checks nothing meanwhile, so `work` must be the planned statements and
 * nothing else. The database user must own the tables.
 */
export async function withoutRules<T>(db: Db, rules: readonly Rule[], work: () => Promise<T>): Promise<T> {
  await lockTables(db, rules);
  for (const [table, trigger] of rules) await db.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
  const result = await work();
  for (const [table, trigger] of rules) await db.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
  return result;
}

/* Tries again, from the start and with every lock let go, while someone else is saving. */
const BUSY_FOR_MS = 5_000;
const RETRY_MS = 100;
export const BUSY = 'Others are saving changes right now, so nothing was changed. Try again in a moment.';
export async function whenFree<T>(attempt: () => Promise<T>): Promise<T> {
  const until = Date.now() + BUSY_FOR_MS;
  for (;;) {
    try {
      return await attempt();
    } catch (err) {
      /* 55P03: a lock asked for with NOWAIT is taken. */
      if (!(err instanceof DatabaseError && err.code === '55P03')) throw err;
      if (Date.now() >= until) throw AppError.conflict(BUSY);
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    }
  }
}
