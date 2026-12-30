import { env } from '../../config/env';
import { lockTables, whenFree, withoutRules, type Rule } from '../../db/append-only';
import { one, rows, transaction, type Db } from '../../db/pool';
import type { PanelUser } from '../../http/auth';
import { AppError } from '../../http/errors';
import type { FinalShownAs } from '../../program/final-view';
import type { DissolveApprovedBody } from './approved-dissolve.schemas';
import { findBatch, lockBatch } from './batches.repository';
import { notBySuper } from './common';
import { confirmIdentity } from './users.service';

/*
 * Dissolve approved batch (docs/DISSOLVE_APPROVED_BATCH.md): the Centre Auditor dissolves a batch the officers have final
 * approved, before it starts. Not the "Dissolve batch" of batch-removals.service.ts, which is for a batch whose students were
 * all sent back, keeps its records, and shares nothing with this.
 *
 * Permanently deleted, as the user decided:
 * - everything recorded about this one batch: the batch, its notifications, transfers, removal records and audit log entries;
 * - the whole officer history of the students in it now, of EVERY batch they were ever in: each approval, rejection and reason,
 *   cleared ones too, with the officers' audit entries on them. Of their approval events only the Auditor's latest approval to
 *   wait for a batch stays.
 * No record of the dissolve is written. The students keep their form, documents, checks, edits, follow-ups and returns, and wait
 * for a batch again (approval_stage BATCH), as if no officer had ever seen them: no level asks a second-approval reason.
 *
 * Other batches keep their own rows, and students who are not in this batch keep everything.
 */

/* The whole feature is behind env.DISSOLVE_APPROVED_BATCH (off by default): while off it is not there, for anyone. */
export const DISSOLVE_APPROVED_OFF = 'Dissolve approved batch is switched off, so nothing was deleted.';
export function assertDissolveApprovedOn(): void {
  if (!env.DISSOLVE_APPROVED_BATCH) throw AppError.notFound(DISSOLVE_APPROVED_OFF);
}

export const NOT_BY_SUPER_APPROVED = 'Only the Centre Auditor dissolves a batch: the Super Admin does not.';
export const NOT_STARTED_APPROVED = 'This batch has already started: it can no longer be dissolved.';
/* The same to a user who is not shown final approvals (program/final-view.ts). */
export const NOT_APPROVED_HIDDEN =
  'This batch can be dissolved here only once the officers have given every student of it their last approval.';
const notApproved = (approved: number, students: number) =>
  `This batch can be dissolved here only while every student of it is final approved: ${approved} of ${students} are now.`;
const NO_STUDENTS_HERE = 'This batch has no students: only a batch whose every student is final approved is dissolved here.';
export const CHANGED = 'The batch changed meanwhile, so nothing was deleted. Reload the page and try again.';
const HAS_DELETED_STUDENT = 'A deleted student is still in this batch, so it cannot be dissolved.';

const RULES = {
  approval_events: ['approval_events', 'approval_events_append_only'],
  audit_logs: ['audit_logs', 'audit_logs_append_only'],
  history_clears: ['history_clears', 'history_clears_append_only'],
  batch_transfers: ['batch_transfers', 'batch_transfers_append_only'],
  batch_removals: ['batch_removals', 'batch_removals_append_only'],
} as const satisfies Record<string, Rule>;

/* The audit rows of an officer's decision on one form (resource_id = the form); the last is from when they decided in Sarthi. */
const DECISIONS_ON_ONE = ['officer.application.approve', 'officer.application.reject', 'edp.application.decision'];
/* Of their approvals of several forms at once (details.applicationIds). */
const DECISIONS_ON_MANY = ['officer.application.approve_many', 'officer.batch.approve'];

export async function dissolveApprovedBatch(
  user: PanelUser,
  id: string,
  body: DissolveApprovedBody,
  as: FinalShownAs = 'APPROVED',
) {
  assertDissolveApprovedOn();
  notBySuper(user, NOT_BY_SUPER_APPROVED);
  await confirmIdentity(user, body.email, body.password);
  return whenFree(() => transaction((db) => dissolve(db, id, as)));
}

async function dissolve(db: Db, id: string, as: FinalShownAs) {
  /* The forms first, then the batch: the order every change of a batch keeps. */
  await db.query(`SELECT id FROM applications WHERE batch_id = $1 ORDER BY id FOR UPDATE`, [id]);
  if (!(await lockBatch(id, db))) throw AppError.notFound('Batch not found');
  const b = (await findBatch(id, db))!;
  /* Read again under the batch's lock: a student added meanwhile counts. */
  const members = await rows<{ id: string; approval_stage: string | null; gone: boolean }>(
    `SELECT id, approval_stage, (deleted_at IS NOT NULL) AS gone FROM applications WHERE batch_id = $1 ORDER BY id`,
    [id],
    db,
  );
  const runs = await one(`SELECT 1 FROM batch_runs WHERE batch_id = $1 LIMIT 1`, [id], db);
  if (b.started_at || runs) throw AppError.conflict(NOT_STARTED_APPROVED);
  if (!members.length) throw AppError.conflict(NO_STUDENTS_HERE);
  if (members.some((m) => m.gone)) throw AppError.conflict(HAS_DELETED_STUDENT);
  const approved = members.filter((m) => m.approval_stage === 'APPROVED').length;
  if (approved < members.length)
    throw AppError.conflict(
      as === 'APPROVED' ? notApproved(approved, members.length) : NOT_APPROVED_HIDDEN,
      'NOT_FINAL_APPROVED',
    );
  const ids = members.map((m) => m.id);

  /*
   * Locked before the rows are chosen: an audit row shared by two batches that are dissolved at the same moment is then read
   * as the first of them left it. The other tables' rows of this batch cannot change while its forms and row are locked.
   */
  await lockTables(db, [RULES.approval_events, RULES.audit_logs]);
  const plan = await planOf(db, id, ids);

  const rules: Rule[] = [
    ...(plan.events.length ? [RULES.approval_events] : []),
    ...(plan.audits.length || plan.sharedAudits.length ? [RULES.audit_logs] : []),
    ...(plan.clears.length ? [RULES.history_clears] : []),
    ...(plan.transfers.length ? [RULES.batch_transfers] : []),
    ...(plan.removals.length ? [RULES.batch_removals] : []),
  ];
  /* Exactly the rows chosen, by their keys: any other number undoes everything. */
  const exactly = async (sql: string, params: unknown[], expected: number) => {
    if (((await db.query(sql, params)).rowCount ?? 0) !== expected) throw AppError.conflict(CHANGED);
  };
  const remove = async (table: string, key: string, type: string, keys: unknown[]) => {
    if (keys.length) await exactly(`DELETE FROM ${table} WHERE ${key} = ANY($1::${type}[])`, [keys], keys.length);
  };
  await withoutRules(db, rules, async () => {
    await remove('approval_events', 'seq', 'bigint', plan.events);
    await remove('history_clears', 'id', 'uuid', plan.clears);
    await remove('batch_transfers', 'id', 'uuid', plan.transfers);
    await remove('batch_removals', 'id', 'uuid', plan.removals);
    await remove('audit_logs', 'id', 'bigint', plan.audits);
    if (plan.sharedAudits.length)
      await exactly(
        `UPDATE audit_logs l SET details = l.details || jsonb_build_object('approved', jsonb_array_length(k.ids), 'applicationIds', k.ids)
         FROM (SELECT x.id, jsonb_agg(v.value ORDER BY v.n) AS ids
                 FROM audit_logs x CROSS JOIN LATERAL jsonb_array_elements(x.details->'applicationIds') WITH ORDINALITY AS v (value, n)
                WHERE x.id = ANY($1::bigint[]) AND v.value #>> '{}' <> ALL($2::text[])
                GROUP BY x.id) k
         WHERE l.id = k.id`,
        [plan.sharedAudits, ids],
        plan.sharedAudits.length,
      );
  });

  /* The students wait for a batch again: out of this one and at that stage in one change (ck_applications_waiting, _in_batch). */
  await exactly(
    `UPDATE applications SET batch_id = NULL, approval_stage = 'BATCH', stage_updated_at = now() WHERE id = ANY($1::uuid[])`,
    [ids],
    ids.length,
  );
  await remove('link_outbox', 'seq', 'bigint', plan.outbox);
  await remove('link_inbound', 'id', 'uuid', plan.inbound);
  /* The read marks go with them (ON DELETE CASCADE). */
  await remove('panel_notifications', 'id', 'uuid', plan.notifications);
  await remove('batches', 'id', 'uuid', [id]);
  return { id, code: b.code, name: b.name, students: ids.length };
}

/* ------------------------------------------------------------------------------------------------------- what goes with it */

/* The keys of every row that goes, and of the shared audit rows that lose this batch's students. Nothing is changed yet. */
async function planOf(db: Db, batchId: string, ids: string[]) {
  const keys = async (sql: string, params: unknown[]) =>
    (await rows<{ key: string | number }>(sql, params, db)).map((r) => r.key);

  /*
   * Every event of these students, whatever batch it was in and cleared or not, but the Auditor's latest approval to wait for a
   * batch (AUDITOR → BATCH). One who has none (imported, or older data) keeps the Auditor's approvals there are.
   */
  const events = await keys(
    `SELECT e.seq AS key FROM unnest($1::uuid[]) AS m (app)
       CROSS JOIN LATERAL (SELECT max(x.seq) AS seq FROM approval_events x
                            WHERE x.application_id = m.app AND x.action = 'APPROVE' AND x.from_stage = 'AUDITOR' AND x.to_stage = 'BATCH') kept
       JOIN approval_events e ON e.application_id = m.app
        AND CASE WHEN kept.seq IS NULL THEN e.from_stage <> 'AUDITOR' ELSE e.seq <> kept.seq END
      ORDER BY e.seq`,
    [ids],
  );
  /* A Clear History that cleared nothing but events that go; one that also cleared something kept stays, with it. */
  const clears = await keys(
    `SELECT DISTINCT e.history_clear_id AS key FROM approval_events e
      WHERE e.seq = ANY($1::bigint[]) AND e.history_clear_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM approval_events o WHERE o.application_id = e.application_id
                          AND o.history_clear_id = e.history_clear_id AND o.seq <> ALL($1::bigint[]))
        AND NOT EXISTS (SELECT 1 FROM application_returns r WHERE r.history_clear_id = e.history_clear_id)`,
    [events],
  );
  const transfers = await keys(
    `SELECT id AS key FROM batch_transfers WHERE original_batch_id = $1 OR from_batch_id = $1 OR to_batch_id = $1`,
    [batchId],
  );
  const removals = await keys(`SELECT id AS key FROM batch_removals WHERE batch_id = $1`, [batchId]);
  const notifications = await keys(`SELECT id AS key FROM panel_notifications WHERE batch_id = $1`, [batchId]);
  /* The old link with Sarthi: its messages about the batch, and the officers' decisions that came back through it. */
  const outbox = await keys(`SELECT seq AS key FROM link_outbox WHERE batch_id = $1 OR from_batch_id = $1`, [batchId]);
  /*
   * Those of this batch alone, known by the time: since the student was last approved to wait, put in a batch or moved into this
   * one. With none of these recorded: all, unless they are known in another batch. They are message ids and hold no reason.
   */
  const inbound = await keys(
    `SELECT i.id AS key FROM link_inbound i
      WHERE i.application_id = ANY($1::uuid[]) AND i.received_at >= coalesce(
        greatest(
          (SELECT max(e.created_at) FROM approval_events e WHERE e.application_id = i.application_id AND e.action = 'APPROVE'
              AND ((e.from_stage = 'AUDITOR' AND e.to_stage = 'BATCH') OR (e.from_stage = 'BATCH' AND e.to_stage <> 'AUDITOR'))),
          (SELECT max(t.created_at) FROM batch_transfers t WHERE t.application_id = i.application_id AND t.to_batch_id = $2)),
        CASE WHEN EXISTS (SELECT 1 FROM batch_transfers o WHERE o.application_id = i.application_id)
               OR EXISTS (SELECT 1 FROM batch_removals o WHERE o.application_id = i.application_id)
             THEN 'infinity'::timestamptz ELSE '-infinity'::timestamptz END)`,
    [ids, batchId],
  );

  /*
   * The audit log: what was done to the batch itself (made, changed, students added and removed, approved as a whole), its
   * moves of students, and the officers' decisions on its students one by one, in any batch.
   */
  const about = await keys(
    `SELECT l.id AS key FROM audit_logs l
      WHERE (l.resource IN ('batch', 'link') AND l.resource_id = $1::text)
         OR (l.action = 'edp.application.batch_transfer' AND $1::text IN (l.details ->> 'from', l.details ->> 'to'))
         OR (l.resource = 'application' AND l.action = ANY($2::text[]) AND l.resource_id = ANY($3::text[]))`,
    [batchId, DECISIONS_ON_ONE, ids],
  );
  /*
   * Approved together: selected forms, maybe of several batches, or an earlier batch as a whole. The row goes only when all its
   * students are of this batch; otherwise these are taken out of it.
   */
  const many = await rows<{ id: number; only: boolean }>(
    `SELECT l.id, (c.mine = c.n) AS only FROM audit_logs l
      CROSS JOIN LATERAL (
        SELECT count(*) AS n, count(*) FILTER (WHERE v.app = ANY($1::text[])) AS mine
          FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(l.details->'applicationIds') = 'array'
                                              THEN l.details->'applicationIds' ELSE '[]' END) AS v (app)
      ) c
      WHERE l.action = ANY($2::text[]) AND NOT (l.resource = 'batch' AND l.resource_id = $3::text) AND c.mine > 0`,
    [ids, DECISIONS_ON_MANY, batchId],
    db,
  );
  return {
    events,
    clears,
    transfers,
    removals,
    notifications,
    outbox,
    inbound,
    audits: [...about, ...many.filter((m) => m.only).map((m) => m.id)],
    sharedAudits: many.filter((m) => !m.only).map((m) => m.id),
  };
}
