import type { Request } from 'express';
import { one, pool, rows, transaction, type Db } from '../../db/pool';
import type { PanelUser } from '../../http/auth';
import { AppError } from '../../http/errors';
import { FOLLOW_UP_KIND, type FollowUpStatus } from '../../program/constants';
import { audit } from '../../services/audit';
import { actor, applicationOf, studentAccount } from './common';
import { CHOOSE_STATUS, type FollowUpBody } from './follow-ups.schemas';

/*
 * The calls made to a student at any stage: each is kept, the newest is the student's current follow-up status. The statuses
 * are the list "Follow-up status" of Masters → Dropdown lists; a follow-up stores the code of one.
 */

/*
 * The name of the status a follow-up stored (SQL, over its code): the list's choice with that code, also once switched off or
 * deleted (the one not deleted first, then the latest deleted); else the code itself.
 */
export const statusName = (code: string) => `coalesce((SELECT o.name_en FROM program_options o
  WHERE o.kind = '${FOLLOW_UP_KIND}' AND o.code = ${code} ORDER BY o.deleted_at DESC NULLS FIRST LIMIT 1), ${code})`;

export interface FollowUpRow {
  status: FollowUpStatus;
  status_label: string;
  note: string | null;
  created_at: Date;
  by: string | null;
}
export const followUpDto = (f: FollowUpRow) => ({
  status: f.status,
  status_label: f.status_label,
  note: f.note,
  at: f.created_at,
  by: f.by,
});

/* The statuses a follow-up can be recorded with now (switched on), in the list's order. */
export const followUpStatuses = (db: Db = pool) =>
  rows<{ code: string; label: string }>(
    `SELECT code, name_en AS label FROM program_options WHERE kind = $1 AND is_active AND deleted_at IS NULL
     ORDER BY display_order, lower(name_en), id`,
    [FOLLOW_UP_KIND],
    db,
  );

/* Newest first. */
export async function followUps(accountId: string, db: Db = pool) {
  await studentAccount(accountId, db);
  const list = await rows<FollowUpRow>(
    `SELECT f.status, ${statusName('f.status')} AS status_label, f.note, f.created_at, u.name AS by
     FROM follow_ups f LEFT JOIN panel_users u ON u.id = f.panel_user_id
     WHERE f.account_id = $1 ORDER BY f.seq DESC`,
    [accountId],
    db,
  );
  return list.map(followUpDto);
}

export const FINAL_NO_FOLLOW_UP = 'This student is finally approved: no follow-up is added any more.';

/* Records a follow-up with a status that is switched on (not for a finally approved student); answers the whole history. */
export async function addFollowUp(req: Request, user: PanelUser, accountId: string, body: FollowUpBody) {
  return transaction(async (db) => {
    await studentAccount(accountId, db);
    if ((await applicationOf(accountId, db))?.approval_stage === 'APPROVED')
      throw AppError.conflict(FINAL_NO_FOLLOW_UP, 'FINALLY_APPROVED');
    if (!(await followUpStatuses(db)).some((s) => s.code === body.status))
      throw AppError.validation([{ field: 'body.status', message: CHOOSE_STATUS }]);
    const saved = (await one<{ seq: number }>(
      `INSERT INTO follow_ups (account_id, status, note, panel_user_id) VALUES ($1, $2, $3, $4) RETURNING seq`,
      [accountId, body.status, body.note || null, user.id],
      db,
    ))!;
    /* Not the note: it may hold anything about a person. */
    await audit.inTx(db, req, {
      action: 'edp.follow_up.create',
      resource: 'student_account',
      resourceId: accountId,
      actor: actor(user),
      details: { followUp: saved.seq, status: body.status, hasNote: !!body.note },
    });
    return followUps(accountId, db);
  });
}
