import type { Request } from 'express';
import { one, pool, rows, transaction, type Db } from '../../db/pool';
import type { PanelUser } from '../../http/auth';
import { AppError } from '../../http/errors';
import { contains, offset, pageMeta } from '../../lib/paging';
import { centreSql } from '../../program/scope';
import { studentName } from '../../program/student-name';
import { audit } from '../../services/audit';
import type { DissolveBatchBody, RemovalListQuery, RemoveMembersBody } from './batch-removals.schemas';
import { findBatch, lockBatch, lockCandidates } from './batches.repository';
import { batch, studentsIn } from './batches.service';
import { actor, notBySuper, people } from './common';

/*
 * Remove from batch and Dissolve batch: what the Centre Auditor does with students the officers sent back to them, before the
 * batch starts. The approval flow does not change: a student comes back to the Auditor only as it always did (a rejection by
 * the Divisional Officer, or by the first level that is on); one still with an officer cannot be taken out.
 *
 * Remove: the selected students leave the batch (applications.batch_id = NULL); they stay with the Auditor with their
 * rejection, history and document checks. Approved again, they wait for a batch (approval.service) and may go into another
 * one. The batch keeps the others and may start with them (its size does not count at the start); Add Candidates may fill the
 * free places, never required.
 * Dissolve: the whole batch, once every student in it is back with the Auditor (or none is left): each one leaves it as above,
 * and the batch is marked deleted (batches.deleted_at), so it is in no list; its row, code and history stay. Its name may be
 * used again.
 *
 * Both need a reason, kept in batch_removals (one row per student; append-only) with who and when; the audit row has the
 * counts and students, not the reason. The Super Admin does neither (403), whatever their permissions. The records are shown
 * in a table only while the Super Admin has switched it on (settings.batch_removals); they are kept either way.
 */

export const NOT_BY_SUPER_BATCH = 'Only the Centre Auditor removes students from a batch or dissolves it: the Super Admin does not.';
export const NOT_STARTED_REMOVE = 'Students can be removed only before the batch starts.';
export const NOT_STARTED_DISSOLVE = 'A batch can be dissolved only before it starts.';
export const RECORDS_OFF = 'The records of removed students and dissolved batches are switched off by the Super Admin.';

const invalid = (field: string, message: string) => AppError.validation([{ field: `body.${field}`, message }]);
const isAre = (n: number) => (n === 1 ? 'is' : 'are');

interface MemberState {
  id: string;
  status: string;
  approval_stage: string | null;
}
/* Back with the Auditor: submitted, at no stage (not with an officer, not waiting for a batch, not finally approved). */
const backWithAuditor = (m: MemberState) => m.status === 'SUBMITTED' && m.approval_stage === null;

/* ------------------------------------------------------------------------------------------------------------- remove */

export async function removeMembers(req: Request, user: PanelUser, id: string, body: RemoveMembersBody) {
  notBySuper(user, NOT_BY_SUPER_BATCH);
  return transaction(async (db) => {
    /* The forms first, then the batch: the order every change of a batch keeps. */
    const found = await lockCandidates(body.ids, db);
    if (!(await lockBatch(id, db))) throw AppError.notFound('Batch not found');
    const b = (await findBatch(id, db))!;
    if (b.started_at) throw AppError.conflict(NOT_STARTED_REMOVE);
    const inBatch = found.filter((c) => c.batch_id === id).map((c) => c.id);
    const outside = body.ids.length - inBatch.length;
    if (outside) throw invalid('ids', `${people(outside)} of the selected ${isAre(outside)} not in this batch.`);
    const states = await rows<MemberState>(
      `SELECT id, status, approval_stage FROM applications WHERE id = ANY($1::uuid[])`,
      [inBatch],
      db,
    );
    const notBack = states.filter((m) => !backWithAuditor(m)).length;
    if (notBack)
      throw AppError.conflict(
        `${people(notBack)} of the selected ${isAre(notBack)} not back with the Auditor: a student can be removed only after the officers have sent them back.`,
        'NOT_WITH_AUDITOR',
      );
    await db.query(`UPDATE applications SET batch_id = NULL WHERE id = ANY($1::uuid[])`, [inBatch]);
    await db.query(
      `INSERT INTO batch_removals (batch_id, application_id, action, reason, panel_user_id, actor_name)
       SELECT $1, x, 'REMOVE', $3, $4, $5 FROM unnest($2::uuid[]) AS x`,
      [id, inBatch, body.reason, user.id, user.name],
    );
    await audit.inTx(db, req, {
      action: 'edp.batch.remove',
      resource: 'batch',
      resourceId: id,
      actor: actor(user),
      details: { removed: inBatch.length, applicationIds: inBatch, students: await studentsIn(db, id), size: b.size },
    });
    return batch(id, db);
  });
}

/* ----------------------------------------------------------------------------------------------------------- dissolve */

export async function dissolveBatch(req: Request, user: PanelUser, id: string, body: DissolveBatchBody) {
  notBySuper(user, NOT_BY_SUPER_BATCH);
  return transaction(async (db) => {
    await db.query(`SELECT id FROM applications WHERE batch_id = $1 AND deleted_at IS NULL ORDER BY id FOR UPDATE`, [id]);
    if (!(await lockBatch(id, db))) throw AppError.notFound('Batch not found');
    const b = (await findBatch(id, db))!;
    if (b.started_at) throw AppError.conflict(NOT_STARTED_DISSOLVE);
    /* Read again under the batch's lock: a student added meanwhile counts. */
    const members = await rows<MemberState>(
      `SELECT id, status, approval_stage FROM applications WHERE batch_id = $1 AND deleted_at IS NULL ORDER BY id`,
      [id],
      db,
    );
    const notBack = members.filter((m) => !backWithAuditor(m)).length;
    if (notBack)
      throw AppError.conflict(
        `A batch can be dissolved only when every student in it is back with the Auditor: ${notBack} of ${members.length} ${isAre(notBack)} not.`,
        'NOT_WITH_AUDITOR',
      );
    const ids = members.map((m) => m.id);
    await db.query(`UPDATE applications SET batch_id = NULL WHERE id = ANY($1::uuid[])`, [ids]);
    await db.query(`UPDATE batches SET deleted_at = now(), updated_by = $2 WHERE id = $1`, [id, user.id]);
    await db.query(
      `INSERT INTO batch_removals (batch_id, application_id, action, reason, panel_user_id, actor_name)
       SELECT $1, x, 'DISSOLVE', $3, $4, $5 FROM unnest(CASE WHEN cardinality($2::uuid[]) = 0 THEN ARRAY[NULL]::uuid[] ELSE $2::uuid[] END) AS x`,
      [id, ids, body.reason, user.id, user.name],
    );
    await audit.inTx(db, req, {
      action: 'edp.batch.dissolve',
      resource: 'batch',
      resourceId: id,
      actor: actor(user),
      details: { code: b.code, name: b.name, students: ids.length, applicationIds: ids },
    });
    return { id, code: b.code, name: b.name, students: ids.length };
  });
}

/* ------------------------------------------------------------------------------------------------------------ records */

/* Whether the records table is shown (settings.batch_removals; no row = off, until the Super Admin switches it on). */
export const REMOVALS_KEY = 'batch_removals';

export async function removalsState(db: Db = pool) {
  const row = await one<{ value: { visible?: unknown }; updated_at: Date; name: string | null }>(
    `SELECT s.value, s.updated_at, u.name FROM settings s LEFT JOIN panel_users u ON u.id = s.updated_by WHERE s.key = $1`,
    [REMOVALS_KEY],
    db,
  );
  return { visible: row?.value?.visible === true, updated_at: row?.updated_at ?? null, updated_by: row?.name ?? null };
}

export async function setRemovalsVisible(req: Request, user: PanelUser, visible: boolean) {
  await transaction(async (db) => {
    await db.query(
      `INSERT INTO settings (key, value, updated_at, updated_by) VALUES ($1, $2, now(), $3)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`,
      [REMOVALS_KEY, JSON.stringify({ visible }), user.id],
    );
    await audit.inTx(db, req, {
      action: 'edp.settings.batch_removals',
      resource: 'setting',
      resourceId: REMOVALS_KEY,
      actor: actor(user),
      details: { visible },
    });
  });
  return removalsState();
}

interface RecordRow {
  id: string;
  action: 'REMOVE' | 'DISSOLVE';
  reason: string;
  created_at: Date;
  by: string;
  batch_id: string;
  batch_code: string;
  batch_name: string;
  dissolved: boolean;
  centre_id: string;
  centre_name: string;
  student_id: string | null;
  student_name: string | null;
  registration_id: string | null;
}

const NAME = studentName().full;

/* The records of the user's centres, newest first; refused while the Super Admin has them switched off. */
export async function removalRecords(q: RemovalListQuery, user: PanelUser) {
  if (!(await removalsState()).visible) throw AppError.forbidden(RECORDS_OFF, 'RECORDS_OFF');
  const params: unknown[] = [];
  let where = centreSql(user.centres, 'b.centre_id', params);
  if (q.search) {
    const n = `$${params.push(contains(q.search))}`;
    where += ` AND (b.code ILIKE ${n} OR b.name ILIKE ${n} OR c.name ILIKE ${n} OR ${NAME} ILIKE ${n}
                    OR p.registration_code ILIKE ${n} OR r.reason ILIKE ${n} OR r.actor_name ILIKE ${n})`;
  }
  const from = `FROM batch_removals r
    JOIN batches b ON b.id = r.batch_id
    JOIN centres c ON c.id = b.centre_id
    LEFT JOIN applications p ON p.id = r.application_id
    LEFT JOIN student_accounts a ON a.id = p.account_id
    WHERE true${where}`;
  const pageParams = [...params];
  const limit = `LIMIT $${pageParams.push(q.limit)} OFFSET $${pageParams.push(offset(q))}`;
  const order = q.sortOrder === 'ASC' ? 'r.seq ASC' : 'r.seq DESC';
  const [count, items] = await Promise.all([
    one<{ total: number }>(`SELECT count(*)::int AS total ${from}`, params),
    rows<RecordRow>(
      `SELECT r.id, r.action, r.reason, r.created_at, r.actor_name AS by, b.id AS batch_id, b.code AS batch_code,
              b.name AS batch_name, (b.deleted_at IS NOT NULL) AS dissolved, c.id AS centre_id, c.name AS centre_name,
              a.id AS student_id, ${NAME} AS student_name, p.registration_code AS registration_id
       ${from} ORDER BY ${order} ${limit}`,
      pageParams,
    ),
  ]);
  return {
    items: items.map((r) => ({
      id: r.id,
      action: r.action,
      reason: r.reason,
      at: r.created_at,
      by: r.by,
      batch: { id: r.batch_id, code: r.batch_code, name: r.batch_name, dissolved: r.dissolved },
      centre: { id: r.centre_id, name: r.centre_name },
      student: r.student_id ? { id: r.student_id, name: r.student_name, registration_id: r.registration_id } : null,
    })),
    meta: pageMeta(q, count!.total),
  };
}
