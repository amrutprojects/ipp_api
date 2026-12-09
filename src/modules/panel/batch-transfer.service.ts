import type { Request } from 'express';
import { one, pool, rows, transaction, type Db } from '../../db/pool';
import type { PanelUser } from '../../http/auth';
import { AppError } from '../../http/errors';
import { actionState, changeBatchState, NOT_NOW } from '../../program/approval';
import { enqueueTransfer } from '../../program/link/outbox';
import { kickLink } from '../../program/link/runtime';
import { audit } from '../../services/audit';
import { runStatus, studentsIn, type RunStatus } from './batches.service';
import { actor, applicationOf, lockedApplication, studentAccount } from './common';

/*
 * Change Batch: an ADMIN moves a student who is back with the Auditor (sent back by the Divisional Officer; also while the
 * candidate corrects the form) to another batch of the student's district that has not started and has a free place by its own
 * saved size. The student's district is that of their form, as when a batch is made (it may have been corrected meanwhile); a
 * form without one keeps to the district of the batch it is in. The approval history is not touched; every move is kept in
 * batch_transfers (ADMIN only, never sent to Sarthi as history). Sarthi is told (TRANSFER) and shows only the student's current
 * batch. Both batches' counts follow from where the students are.
 */

export interface BatchRef {
  id: string;
  code: string;
  name: string;
}
export interface BatchOption extends BatchRef {
  district: { id: string; name: string } | null;
  centre: { id: string; name: string; code: string | null };
  size: number;
  students: number;
  remaining: number;
  final_approved: number;
  status: RunStatus;
}

interface OptionRow {
  id: string;
  code: string;
  name: string;
  size: number;
  district_id: string;
  district_name: string;
  centre_id: string;
  centre_name: string;
  centre_code: string | null;
  started_at: Date | null;
  ended_at: Date | null;
  students: number;
  final_approved: number;
}

const OPTION = `SELECT b.id, b.code, b.name, b.size, b.district_id, d.name AS district_name,
    c.id AS centre_id, c.name AS centre_name, c.code AS centre_code, b.started_at, b.ended_at,
    (SELECT count(*)::int FROM applications x WHERE x.batch_id = b.id AND x.deleted_at IS NULL) AS students,
    (SELECT count(*)::int FROM applications x WHERE x.batch_id = b.id AND x.deleted_at IS NULL AND x.approval_stage = 'APPROVED')
      AS final_approved
  FROM batches b JOIN districts d ON d.id = b.district_id JOIN centres c ON c.id = b.centre_id
  WHERE b.deleted_at IS NULL`;

const optionDto = (b: OptionRow): BatchOption => ({
  id: b.id,
  code: b.code,
  name: b.name,
  district: { id: b.district_id, name: b.district_name },
  centre: { id: b.centre_id, name: b.centre_name, code: b.centre_code },
  size: b.size,
  students: b.students,
  remaining: Math.max(b.size - b.students, 0),
  final_approved: b.final_approved,
  status: runStatus(b),
});

/* The student's form, checked: Change Batch is allowed for it now (409 with the reason otherwise). */
async function movable(db: Db, accountId: string, lock: boolean) {
  await studentAccount(accountId, db);
  const p = lock ? await lockedApplication(accountId, db) : await applicationOf(accountId, db);
  if (!p) throw AppError.conflict(NOT_NOW.NOT_SUBMITTED, 'NOT_ALLOWED_NOW');
  const allowed = changeBatchState((await actionState(db, p.id))!);
  if (!allowed.allowed) throw AppError.conflict(allowed.reason!, 'NOT_ALLOWED_NOW');
  /* The district of the form now, else that of the batch the student is in. */
  const district = (await one<{ id: string; name: string }>(
    `SELECT d.id, d.name FROM applications p JOIN batches b ON b.id = p.batch_id
     JOIN districts d ON d.id = coalesce(p.district_id, b.district_id) WHERE p.id = $1`,
    [p.id],
    db,
  ))!;
  const centre = (await one<{ centre_id: string }>(`SELECT centre_id FROM batches WHERE id = $1`, [p.batch_id], db))!;
  return { id: p.id, batch_id: p.batch_id!, district, centre_id: centre.centre_id };
}

/*
 * The student's batch now, and the batches they may be moved to: of their district and of the centre of the batch they are in
 * (centres decide their own batches), not started, a free place, not their own.
 */
export async function batchOptions(
  accountId: string,
): Promise<{ district: { id: string; name: string }; current: BatchOption; options: BatchOption[] }> {
  const p = await movable(pool, accountId, false);
  const current = await one<OptionRow>(`${OPTION} AND b.id = $1`, [p.batch_id]);
  if (!current) throw AppError.conflict(NOT_NOW.NOT_IN_BATCH, 'NOT_ALLOWED_NOW');
  const others = await rows<OptionRow>(
    `${OPTION} AND b.district_id = $1 AND b.centre_id = $3 AND b.id <> $2 AND b.started_at IS NULL ORDER BY lower(b.name), b.id`,
    [p.district.id, current.id, p.centre_id],
  );
  return {
    district: p.district,
    current: optionDto(current),
    options: others.filter((b) => b.students < b.size).map(optionDto),
  };
}

/* Moves the student; 409 says why not (full, started, other district, the same batch, or not allowed now). */
export async function transferStudent(
  req: Request,
  user: PanelUser,
  accountId: string,
  batchId: string,
): Promise<{ from: { id: string; name: string }; to: { id: string; name: string } }> {
  const moved = await transaction(async (db) => {
    /* The form first, then both batches in one order: two moves into the last free place cannot both get it. */
    const p = await movable(db, accountId, true);
    if (p.batch_id === batchId) throw AppError.conflict('The student is already in this batch.', 'SAME_BATCH');
    const locked = await rows<{ id: string; name: string; district_id: string; centre_id: string; size: number; started_at: Date | null }>(
      `SELECT id, name, district_id, centre_id, size, started_at FROM batches WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL ORDER BY id FOR UPDATE`,
      [[p.batch_id, batchId]],
      db,
    );
    const from = locked.find((b) => b.id === p.batch_id);
    const to = locked.find((b) => b.id === batchId);
    if (!to) throw AppError.notFound('Batch not found');
    if (!from) throw AppError.conflict(NOT_NOW.NOT_IN_BATCH, 'NOT_ALLOWED_NOW');
    if (to.district_id !== p.district.id)
      throw AppError.conflict(`A student can be moved only to a batch of their district (${p.district.name}).`, 'OTHER_DISTRICT');
    if (to.centre_id !== p.centre_id)
      throw AppError.conflict('A student can be moved only to a batch of the same centre.', 'OTHER_CENTRE');
    if (to.started_at) throw AppError.conflict('This batch has already started: no student can be added to it.', 'BATCH_STARTED');
    if ((await studentsIn(db, to.id)) >= to.size) throw AppError.conflict('This batch is full.', 'BATCH_FULL');

    /* The batch the student was first in: that of their first move, else the one they are leaving. */
    const first = await one<{ original_batch_id: string }>(
      `SELECT original_batch_id FROM batch_transfers WHERE application_id = $1 ORDER BY seq LIMIT 1`,
      [p.id],
      db,
    );
    await db.query(`UPDATE applications SET batch_id = $2 WHERE id = $1`, [p.id, to.id]);
    await db.query(
      `INSERT INTO batch_transfers (application_id, original_batch_id, from_batch_id, to_batch_id, panel_user_id, actor_name)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [p.id, first?.original_batch_id ?? from.id, from.id, to.id, user.id, user.name],
    );
    await enqueueTransfer(db, p.id, from.id, to.id);
    await audit.inTx(db, req, {
      action: 'edp.application.batch_transfer',
      resource: 'student_account',
      resourceId: accountId,
      actor: actor(user),
      details: { applicationId: p.id, from: from.id, to: to.id },
    });
    return { from: { id: from.id, name: from.name }, to: { id: to.id, name: to.name } };
  });
  kickLink();
  return moved;
}

/* Every move of the student between batches, oldest first (ADMIN only). */
export async function batchTransfers(accountId: string) {
  await studentAccount(accountId);
  const list = await rows<{
    id: string;
    at: Date;
    by: string | null;
    o_id: string;
    o_code: string;
    o_name: string;
    f_id: string;
    f_code: string;
    f_name: string;
    t_id: string;
    t_code: string;
    t_name: string;
  }>(
    `SELECT t.id, t.created_at AS at, t.actor_name AS by,
            o.id AS o_id, o.code AS o_code, o.name AS o_name, f.id AS f_id, f.code AS f_code, f.name AS f_name,
            n.id AS t_id, n.code AS t_code, n.name AS t_name
     FROM batch_transfers t JOIN applications p ON p.id = t.application_id
     JOIN batches o ON o.id = t.original_batch_id JOIN batches f ON f.id = t.from_batch_id JOIN batches n ON n.id = t.to_batch_id
     WHERE p.account_id = $1 ORDER BY t.seq`,
    [accountId],
  );
  return list.map((t) => ({
    id: t.id,
    original_batch: { id: t.o_id, code: t.o_code, name: t.o_name },
    from_batch: { id: t.f_id, code: t.f_code, name: t.f_name },
    to_batch: { id: t.t_id, code: t.t_code, name: t.t_name },
    by: t.by,
    at: t.at,
  }));
}
