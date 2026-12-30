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
 * Everything recorded about this one batch is permanently deleted, as the user decided: the batch, its students' approval
 * events in it, its notifications, transfers and removal records, and its audit log entries. No record of the dissolve is
 * written. Its students keep their form, documents, checks, edits, follow-ups and the Auditor's approval, and wait for a
 * batch again (approval_stage BATCH), as if they had never been in this one.
 *
 * What of a student's history belongs to the batch: approval_events and the officers' audit rows carry no batch, so each
 * student's present stay in it is worked out (staysOf). When it cannot be told, the rows are kept.
 */

/* The whole feature is behind env.DISSOLVE_APPROVED_BATCH (off by default): while off it is not there, for anyone. */
export const DISSOLVE_APPROVED_OFF = 'Dissolve approved batch is switched off, so nothing was deleted.';
export function assertDissolveApprovedOn(): void {
  if (!env.DISSOLVE_APPROVED_BATCH) throw AppError.notFound(DISSOLVE_APPROVED_OFF);
}

export const NOT_BY_SUPER_APPROVED = 'Only the Centre Auditor dissolves a batch: the Super Admin does not.';
export const NOT_STARTED_APPROVED = 'This batch has already started: it can no longer be dissolved.';
/* The same to a user who is not shown final approvals (program/final-view.ts). */
export const NOT_APPROVED_HIDDEN = 'This batch can be dissolved here only once the officers have given every student of it their last approval.';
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

const OFFICER_STAGES = `('DIVISION', 'COEP', 'HEAD_OFFICE', 'ADMIN')`;
/* The audit rows of an officer's decision on one form (resource_id = the form); the last is from when they decided in Sarthi. */
const DECISIONS_ON_ONE = ['officer.application.approve', 'officer.application.reject', 'edp.application.decision'];

export async function dissolveApprovedBatch(user: PanelUser, id: string, body: DissolveApprovedBody, as: FinalShownAs = 'APPROVED') {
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
    throw AppError.conflict(as === 'APPROVED' ? notApproved(approved, members.length) : NOT_APPROVED_HIDDEN, 'NOT_FINAL_APPROVED');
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
                WHERE x.id = ANY($1::bigint[]) AND NOT EXISTS (
                  SELECT 1 FROM unnest($2::uuid[], $3::timestamptz[]) AS s (app, since)
                   WHERE s.app::text = v.value #>> '{}' AND x.created_at >= s.since)
                GROUP BY x.id) k
         WHERE l.id = k.id`,
        [plan.sharedAudits, plan.stays.map((s) => s.id), plan.stays.map((s) => s.since)],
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

/*
 * A student's present stay in the batch: the events from `from_seq` on, and what was decided since `since`. `whole` = every
 * officer's event they have. Neither = it cannot be told: their events are kept.
 */
interface Stay {
  id: string;
  from_seq: number | null;
  since: string;
  whole: boolean;
}

/*
 * When each student came into the batch, by the latest of:
 * - the Auditor's approval that let them wait for a batch (AUDITOR → BATCH; kept, what is after it goes) and their being put
 *   in a batch (BATCH → an officer level, by Create batch or Add Candidates; goes);
 * - their last move into this batch (Change Batch): from the Auditor's next sending on, which is the first thing that can
 *   happen after a move. So everything of the batch before stays.
 * None of these recorded (a form imported from the old system): if no transfer or removal shows them in another batch either,
 * they were only ever in this one, and an officer decides only on a form in a batch (ck_applications_in_batch), so the
 * officers' events go and the Auditor's stay. Otherwise nothing of them is deleted.
 * The dates used are the Auditor's and the transfers', which the approval date edit never changes; compared in the database,
 * at full precision.
 */
const staysOf = (db: Db, batchId: string, ids: string[]) =>
  rows<Stay>(
    `WITH entry AS (
       SELECT m.id, e.seq, e.created_at, CASE WHEN e.from_stage = 'AUDITOR' THEN e.seq + 1 ELSE e.seq END AS from_seq
         FROM unnest($1::uuid[]) AS m (id)
         LEFT JOIN LATERAL (
           SELECT x.seq, x.created_at, x.from_stage FROM approval_events x
            WHERE x.application_id = m.id AND x.action = 'APPROVE'
              AND ((x.from_stage = 'AUDITOR' AND x.to_stage = 'BATCH') OR (x.from_stage = 'BATCH' AND x.to_stage <> 'AUDITOR'))
            ORDER BY x.seq DESC LIMIT 1
         ) e ON true
     ), stay AS (
       SELECT n.id, n.from_seq, n.created_at, t.created_at AS moved_at,
              (SELECT least(min(a.seq) FILTER (WHERE a.created_at >= t.created_at), max(a.seq)) FROM approval_events a
                WHERE a.application_id = n.id AND a.action = 'APPROVE' AND a.from_stage = 'AUDITOR'
                  AND a.seq > coalesce(n.seq, 0)) AS moved_seq,
              EXISTS (SELECT 1 FROM batch_transfers o WHERE o.application_id = n.id)
                OR EXISTS (SELECT 1 FROM batch_removals o WHERE o.application_id = n.id) AS elsewhere
         FROM entry n
         LEFT JOIN LATERAL (
           SELECT x.created_at FROM batch_transfers x
            WHERE x.application_id = n.id AND x.to_batch_id = $2 AND x.created_at >= coalesce(n.created_at, '-infinity')
            ORDER BY x.seq DESC LIMIT 1
         ) t ON true
     )
     SELECT id,
            CASE WHEN moved_at IS NOT NULL THEN moved_seq ELSE from_seq END AS from_seq,
            CASE WHEN moved_at IS NOT NULL THEN CASE WHEN moved_seq IS NULL THEN 'infinity' ELSE moved_at END
                 WHEN created_at IS NOT NULL THEN created_at
                 WHEN elsewhere THEN 'infinity' ELSE '-infinity' END::text AS since,
            (moved_at IS NULL AND created_at IS NULL AND NOT elsewhere) AS whole
       FROM stay ORDER BY id`,
    [ids, batchId],
    db,
  );

/* The keys of every row that goes, and of the shared audit rows that lose this batch's students. Nothing is changed yet. */
async function planOf(db: Db, batchId: string, ids: string[]) {
  const stays = await staysOf(db, batchId, ids);
  const keys = async (sql: string, params: unknown[]) => (await rows<{ key: string | number }>(sql, params, db)).map((r) => r.key);
  const apps = stays.map((s) => s.id);
  const since = stays.map((s) => s.since);

  const events = await keys(
    `SELECT e.seq AS key FROM unnest($1::uuid[], $2::bigint[], $3::boolean[]) AS s (app, from_seq, whole)
       JOIN approval_events e ON e.application_id = s.app
        AND (e.seq >= s.from_seq OR (s.whole AND e.from_stage IN ${OFFICER_STAGES}))
      ORDER BY e.seq`,
    [apps, stays.map((s) => s.from_seq), stays.map((s) => s.whole)],
  );
  /* A Clear History that cleared nothing but events that go now; one that also cleared something kept stays, with it. */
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
  const inbound = await keys(
    `SELECT i.id AS key FROM link_inbound i JOIN unnest($1::uuid[], $2::timestamptz[]) AS s (app, since)
         ON i.application_id = s.app AND i.received_at >= s.since`,
    [apps, since],
  );

  /*
   * The audit log: what was done to the batch itself (made, changed, students added and removed, approved as a whole), its
   * moves of students, and the officers' decisions on its students one by one during their stay.
   */
  const about = await keys(
    `SELECT l.id AS key FROM audit_logs l
      WHERE (l.resource IN ('batch', 'link') AND l.resource_id = $1::text)
         OR (l.action = 'edp.application.batch_transfer' AND $1::text IN (l.details ->> 'from', l.details ->> 'to'))
         OR (l.resource = 'application' AND l.action = ANY($2::text[]) AND EXISTS (
               SELECT 1 FROM unnest($3::uuid[], $4::timestamptz[]) AS s (app, since)
                WHERE s.app::text = l.resource_id AND l.created_at >= s.since))`,
    [batchId, DECISIONS_ON_ONE, apps, since],
  );
  /* Selected forms approved together may be of several batches: the row goes only when none of the others is in it. */
  const many = await rows<{ id: number; only: boolean }>(
    `SELECT l.id, (c.mine = c.n) AS only FROM audit_logs l
      CROSS JOIN LATERAL (
        SELECT count(*) AS n, count(s.app) AS mine
          FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(l.details->'applicationIds') = 'array'
                                              THEN l.details->'applicationIds' ELSE '[]' END) AS v (app)
          LEFT JOIN unnest($1::uuid[], $2::timestamptz[]) AS s (app, since) ON s.app::text = v.app AND l.created_at >= s.since
      ) c
      WHERE l.action = 'officer.application.approve_many' AND c.mine > 0`,
    [apps, since],
    db,
  );
  return {
    stays,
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
