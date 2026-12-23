import { DatabaseError } from 'pg';
import { env } from '../../config/env';
import { one, pool, rows, transaction, type Db } from '../../db/pool';
import type { PanelUser } from '../../http/auth';
import { AppError } from '../../http/errors';
import type { RefusedStudent } from '../../http/errors';
import { listPdf } from '../../lib/pdf';
import { STAGE_NAME, type StagePoint } from '../../program/constants';
import { APPROVAL_LEVEL_NAME } from '../../program/approval';
import { studentName } from '../../program/student-name';
import { EDITABLE_LEVELS, type EditableLevel, type PreviewBody } from './approval-dates.schemas';

/*
 * Approval date edit (docs/APPROVAL_DATE_EDIT.md). The Super Admin changes the real date and time a batch was approved at an
 * officer level (Divisional Officer / COEP / Head Office). It is the actual data that changes, not a display override:
 *
 *   A) approval_events.created_at — the latest not-cleared APPROVE of each student whose from_stage is the chosen level.
 *   B) applications.stage_updated_at — synced, but only where the edited event is that student's latest transition (max seq).
 *   C) audit_logs.created_at — the approve rows that recorded those approvals (shifted to the new time). An approve_many row
 *      that also covers students of other batches is left untouched and listed on its own (it must not move another batch).
 *
 * No audit row is written for the edit itself. The final-approval notifications are informational and left as they are.
 *
 * Time zone: the four columns are timestamptz (an absolute instant). The Super Admin types a wall-clock time in IST; it is
 * turned into the instant with `AT TIME ZONE 'Asia/Kolkata'` and stored like a normal approval. Everything is shown back in
 * IST. The server's session time zone is never relied on.
 *
 * The whole feature is behind env.APPROVAL_DATE_EDIT (off by default). The database refuses these changes (approval_events and
 * audit_logs are append-only, applications.updated_at is always now()), so withoutDateRules() below switches those three
 * triggers off for the three updates and on again, in the same transaction. This service is the only caller.
 */

export const APPROVAL_DATE_EDIT_OFF = 'Approval date editing is switched off.';
export const enabled = (): boolean => env.APPROVAL_DATE_EDIT;
/* The guard the routes use (also so the service can never run while the switch is off). */
export function assertEnabled(): void {
  if (!enabled()) throw AppError.notFound(APPROVAL_DATE_EDIT_OFF);
}

const AUDIT_ACTIONS = ['officer.application.approve', 'officer.application.approve_many', 'officer.batch.approve'] as const;

const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
/* A moment in IST: DD/MM/YYYY HH:MM (for the printable preview and the refusal messages). */
export const istDateTime = (at: Date | string | null): string => {
  if (!at) return '—';
  const p = Object.fromEntries(clock.formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
};

interface StudentRow {
  id: string;
  registration_code: string | null;
  name: string;
  stage_updated_at: Date | null;
  seq: string | null;
  to_stage: StagePoint | null;
  old_at: Date | null;
  prev_at: Date | null;
  next_at: Date | null;
  is_latest: boolean | null;
}

export interface EventChange {
  registrationId: string | null;
  name: string;
  from: string;
  to: string | null;
  oldAt: string;
  newAt: string;
}
export interface StageChange {
  registrationId: string | null;
  name: string;
  oldAt: string | null;
  newAt: string;
}
export interface AuditChange {
  id: number;
  action: string;
  resource: string;
  resourceId: string | null;
  oldAt: string;
  newAt: string;
}
export interface SharedAudit {
  id: number;
  action: string;
  resourceId: string | null;
  oldAt: string;
  /* The other batches (codes) a shared approve_many row also covers. */
  otherBatches: string[];
}
/* A student whose approval has no audit row at its time (the two dates were already apart): nothing in the audit log moves. */
export interface UnmatchedAudit {
  registrationId: string | null;
  name: string;
  oldAt: string;
}
export interface Preview {
  batch: { id: string; code: string; name: string };
  level: EditableLevel;
  levelName: string;
  newAt: string;
  students: number;
  approvalEvents: EventChange[];
  stageUpdated: StageChange[];
  auditLogs: AuditChange[];
  auditLogsShared: SharedAudit[];
  auditLogsMissing: UnmatchedAudit[];
  blockers: RefusedStudent[];
  canApply: boolean;
}

/* What a compute pass works out: the rows to change, the rows left alone, and the reasons it cannot be applied. */
interface Plan extends Preview {
  newAtDate: Date;
  eventSeqs: string[];
  stageAppIds: string[];
  auditIds: number[];
}

const sameInstant = (a: Date | null, b: Date) => a !== null && a.getTime() === b.getTime();

/* Reads the batch, resolves the IST time to an instant, and works out every row that would change (read only). */
async function compute(db: Db, body: PreviewBody): Promise<Plan> {
  const level = body.level;
  const levelName = APPROVAL_LEVEL_NAME[level];

  const batch = await one<{ id: string; code: string; name: string; started_at: Date | null }>(
    `SELECT id, code, name, started_at FROM batches WHERE id = $1 AND deleted_at IS NULL`,
    [body.batchId],
    db,
  );
  if (!batch) throw AppError.notFound('Batch');

  const { newAt, now } = (await one<{ newAt: Date; now: Date }>(
    `SELECT ($1::timestamp AT TIME ZONE 'Asia/Kolkata') AS "newAt", now() AS now`,
    [body.at],
    db,
  ))!;

  /*
   * One row per student of the batch: their latest not-cleared APPROVE at this level (none = not approved there yet), its
   * seq-neighbours' times (the new time must stay between them), and whether it is the student's latest transition (max seq).
   */
  const students = await rows<StudentRow>(
    `WITH apps AS (
       SELECT p.id, p.registration_code, p.stage_updated_at,
              coalesce(${studentName('sa').full}, p.registration_code, 'A student') AS name
         FROM applications p JOIN student_accounts sa ON sa.id = p.account_id
        WHERE p.batch_id = $1 AND p.deleted_at IS NULL
     ),
     edited AS (
       SELECT DISTINCT ON (e.application_id) e.application_id, e.seq, e.to_stage, e.created_at AS old_at
         FROM approval_events e JOIN apps a ON a.id = e.application_id
        WHERE e.cleared_at IS NULL AND e.action = 'APPROVE' AND e.from_stage = $2
        ORDER BY e.application_id, e.seq DESC
     )
     SELECT a.id, a.registration_code, a.name, a.stage_updated_at,
            ed.seq::text AS seq, ed.to_stage, ed.old_at,
            (SELECT max(x.created_at) FROM approval_events x WHERE x.application_id = a.id AND x.seq < ed.seq) AS prev_at,
            (SELECT min(x.created_at) FROM approval_events x WHERE x.application_id = a.id AND x.seq > ed.seq) AS next_at,
            (ed.seq = (SELECT max(x.seq) FROM approval_events x WHERE x.application_id = a.id)) AS is_latest
       FROM apps a LEFT JOIN edited ed ON ed.application_id = a.id
      ORDER BY a.registration_code`,
    [batch.id, level],
    db,
  );

  const edited = students.filter((s) => s.seq !== null);
  const missing = students.filter((s) => s.seq === null);
  const blockers: RefusedStudent[] = [];
  const student = (s: StudentRow, reason: string): RefusedStudent => ({
    registration_id: s.registration_code,
    name: s.name,
    reason,
  });
  const note = (reason: string): RefusedStudent => ({ registration_id: null, name: `Batch ${batch.code}`, reason });

  /* The chosen level must be fully approved first: every student of the batch has an approval there. */
  if (students.length === 0) blockers.push(note('The batch has no students.'));
  for (const s of missing) blockers.push(student(s, `Not approved by ${levelName} yet, so its date cannot be set.`));

  /* The new time cannot be in the future. */
  if (newAt.getTime() > now.getTime())
    blockers.push(note(`The new time (${istDateTime(newAt)}) is in the future. Choose a time that has already passed.`));

  /*
   * A batch cannot have started before its final approval: the Head Office's, or that of the last level that was on when it was
   * given (COEP or the Divisional Officer while the later levels are off).
   */
  const isFinal = level === 'HEAD_OFFICE' || edited.some((s) => s.to_stage === 'APPROVED');
  if (isFinal && batch.started_at && batch.started_at.getTime() < newAt.getTime())
    blockers.push(
      note(
        `The batch started on ${istDateTime(batch.started_at)}, before the new ${levelName} approval time (${istDateTime(newAt)}). ` +
          `A batch cannot start before it is finally approved.`,
      ),
    );

  /* Each student's history stays in order: the new time between the event before it and the one after it (by seq). */
  for (const s of edited) {
    if (s.prev_at && newAt.getTime() < s.prev_at.getTime())
      blockers.push(
        student(
          s,
          `The new time is before their earlier step on ${istDateTime(s.prev_at)}; it would break the order of their history.`,
        ),
      );
    if (s.next_at && newAt.getTime() > s.next_at.getTime())
      blockers.push(
        student(
          s,
          `The new time is after their next step on ${istDateTime(s.next_at)}; it would break the order of their history.`,
        ),
      );
  }

  const approvalEvents: EventChange[] = edited.map((s) => ({
    registrationId: s.registration_code,
    name: s.name,
    from: STAGE_NAME[level as StagePoint],
    to: s.to_stage ? STAGE_NAME[s.to_stage] : null,
    oldAt: s.old_at!.toISOString(),
    newAt: newAt.toISOString(),
  }));

  /* B) stage_updated_at: only where the edited event is the student's latest transition and the value would really change. */
  const stageRows = edited.filter((s) => s.is_latest && !sameInstant(s.stage_updated_at, newAt));
  const stageUpdated: StageChange[] = stageRows.map((s) => ({
    registrationId: s.registration_code,
    name: s.name,
    oldAt: s.stage_updated_at ? s.stage_updated_at.toISOString() : null,
    newAt: newAt.toISOString(),
  }));

  /*
   * C/D) the audit rows that recorded these approvals. An approval and its audit row are written in one transaction, so they
   * have the same time and the same officer. The times are compared inside the database, never through a JavaScript Date: the
   * columns keep microseconds and a Date only milliseconds, so a real approval would never be found. Approvals of one student
   * can share a time and an officer (two levels set to the same minute by this tool): the first approval (by seq) then belongs
   * to the first audit row (by id), so a row of another level is never moved.
   */
  const appIds = students.map((s) => s.id);
  const appIdSet = new Set(appIds);
  const auditLogs: AuditChange[] = [];
  const auditLogsShared: SharedAudit[] = [];
  const auditLogsMissing: UnmatchedAudit[] = [];
  if (edited.length) {
    const found = await rows<{
      id: number;
      action: string;
      resource: string;
      resource_id: string | null;
      old_at: Date;
      details: { applicationIds?: string[] } | null;
      seqs: string[];
    }>(
      `WITH approvals AS (
         SELECT e.seq, e.application_id::text AS app_id, e.created_at, e.panel_user_id,
                row_number() OVER (PARTITION BY e.application_id, e.created_at, e.panel_user_id ORDER BY e.seq) AS nth,
                count(*) OVER (PARTITION BY e.application_id, e.created_at, e.panel_user_id) AS together
           FROM approval_events e
          WHERE e.application_id = ANY($2::uuid[]) AND e.action = 'APPROVE' AND e.from_stage IN ('DIVISION', 'COEP', 'HEAD_OFFICE', 'ADMIN')
       ),
       covered AS (
         SELECT al.id, c.app_id, al.created_at, al.actor_id,
                row_number() OVER (PARTITION BY c.app_id, al.created_at, al.actor_id ORDER BY al.id) AS nth
           FROM audit_logs al
          CROSS JOIN LATERAL (
            SELECT DISTINCT v AS app_id
              FROM jsonb_array_elements_text(
                     CASE WHEN jsonb_typeof(al.details->'applicationIds') = 'array' THEN al.details->'applicationIds'
                          ELSE jsonb_build_array(al.resource_id) END) v
          ) c
          WHERE al.action = ANY($1::text[])
            AND al.created_at IN (SELECT created_at FROM approvals WHERE seq = ANY($3::bigint[]))
            AND c.app_id IN (SELECT app_id FROM approvals)
       )
       SELECT al.id, al.action, al.resource, al.resource_id, al.created_at AS old_at, al.details,
              array_agg(a.seq::text ORDER BY a.seq) AS seqs
         FROM approvals a
         JOIN covered c ON c.app_id = a.app_id AND c.created_at = a.created_at
                       AND c.actor_id IS NOT DISTINCT FROM a.panel_user_id AND (a.together = 1 OR c.nth = a.nth)
         JOIN audit_logs al ON al.id = c.id
        WHERE a.seq = ANY($3::bigint[])
        GROUP BY al.id
        ORDER BY al.id`,
      [AUDIT_ACTIONS, appIds, edited.map((s) => s.seq)],
      db,
    );
    const recorded = new Set(found.flatMap((a) => a.seqs));
    for (const s of edited)
      if (!recorded.has(s.seq!))
        auditLogsMissing.push({ registrationId: s.registration_code, name: s.name, oldAt: s.old_at!.toISOString() });
    /* The other batches a shared approve_many row touches, by its outside application ids (for the "left untouched" list). */
    const outsideIds = new Set<string>();
    for (const a of found)
      if (a.action === 'officer.application.approve_many')
        for (const id of a.details?.applicationIds ?? []) if (!appIdSet.has(id)) outsideIds.add(id);
    const otherBatchOf = new Map<string, string>();
    if (outsideIds.size) {
      const codes = await rows<{ id: string; code: string }>(
        `SELECT p.id::text AS id, b.code FROM applications p JOIN batches b ON b.id = p.batch_id WHERE p.id = ANY($1::uuid[])`,
        [[...outsideIds]],
        db,
      );
      for (const c of codes) otherBatchOf.set(c.id, c.code);
    }
    for (const a of found) {
      const outside =
        a.action === 'officer.application.approve_many'
          ? (a.details?.applicationIds ?? []).filter((id) => !appIdSet.has(id))
          : [];
      if (outside.length)
        auditLogsShared.push({
          id: a.id,
          action: a.action,
          resourceId: a.resource_id,
          oldAt: a.old_at.toISOString(),
          otherBatches: [...new Set(outside.map((id) => otherBatchOf.get(id)).filter((c): c is string => !!c))].sort(),
        });
      else if (!sameInstant(a.old_at, newAt))
        auditLogs.push({
          id: a.id,
          action: a.action,
          resource: a.resource,
          resourceId: a.resource_id,
          oldAt: a.old_at.toISOString(),
          newAt: newAt.toISOString(),
        });
    }
  }

  return {
    batch: { id: batch.id, code: batch.code, name: batch.name },
    level,
    levelName,
    newAt: newAt.toISOString(),
    students: students.length,
    approvalEvents,
    stageUpdated,
    auditLogs,
    auditLogsShared,
    auditLogsMissing,
    blockers,
    canApply: blockers.length === 0,
    newAtDate: newAt,
    eventSeqs: edited.map((s) => s.seq!),
    stageAppIds: stageRows.map((s) => s.id),
    auditIds: auditLogs.map((a) => a.id),
  };
}

const view = (p: Plan): Preview => {
  const { newAtDate: _n, eventSeqs: _e, stageAppIds: _s, auditIds: _a, ...rest } = p;
  return rest;
};

/* The read-only preview: exactly which rows would change. Nothing is written. */
export async function preview(body: PreviewBody): Promise<Preview> {
  assertEnabled();
  return view(await compute(pool, body));
}

export interface Applied {
  batch: { id: string; code: string; name: string };
  level: EditableLevel;
  newAt: string;
  approvalEvents: number;
  stageUpdated: number;
  auditLogs: number;
  auditLogsLeft: number;
  /* Students whose approval had no audit row at its time. */
  auditLogsMissing: number;
}

/* The triggers that keep these dates as they are, by table. */
const DATE_RULES = [
  ['applications', 'applications_updated_at'],
  ['approval_events', 'approval_events_append_only'],
  ['audit_logs', 'audit_logs_append_only'],
] as const;

/*
 * Runs `work` with those triggers off. Switching a trigger is part of the transaction: only this transaction sees it off, and
 * an error or a crash leaves it on. The tables are locked against other writers meanwhile (reading goes on), so `work` must be
 * the updates and nothing else. The locks are asked for without waiting: waiting for one while holding another could deadlock
 * with an officer's decision, and would hold up every writer behind it. The database user must own the tables.
 */
export async function withoutDateRules<T>(db: Db, work: () => Promise<T>): Promise<T> {
  await db.query(`LOCK TABLE ${DATE_RULES.map(([table]) => table).join(', ')} IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
  for (const [table, trigger] of DATE_RULES) await db.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
  const result = await work();
  for (const [table, trigger] of DATE_RULES) await db.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
  return result;
}

/* Tries again, from the start and with every lock let go, while someone else is saving. */
const BUSY_FOR_MS = 5_000;
const RETRY_MS = 100;
export const BUSY = 'Others are saving changes right now, so nothing was changed. Try again in a moment.';
async function whenFree<T>(attempt: () => Promise<T>): Promise<T> {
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

/*
 * Applies the change in one transaction: it works the set out again from the live data (never a stale preview), refuses with
 * the same reasons if anything blocks it, then changes the three places.
 */
export async function apply(_user: PanelUser, body: PreviewBody): Promise<Applied> {
  assertEnabled();
  return whenFree(() => transaction((db) => change(db, body)));
}

async function change(db: Db, body: PreviewBody): Promise<Applied> {
  /*
   * Lock the batch's forms first, in id order, as an officer's decision does (lockDecidable): a decision made at the same
   * moment is then either finished and seen below, or waits for this change. Without it, stage_updated_at of a form decided
   * in between would be set back to this older date.
   */
  await db.query(`SELECT id FROM applications WHERE batch_id = $1 AND deleted_at IS NULL ORDER BY id FOR UPDATE`, [body.batchId]);
  const plan = await compute(db, body);
  if (!plan.canApply)
    throw AppError.conflict('The approval date cannot be changed. See the reasons against each student.').about(plan.blockers);

  const at = plan.newAtDate;
  let approvalEvents = 0;
  let stageUpdated = 0;
  let auditLogs = 0;
  await withoutDateRules(db, async () => {
    if (plan.eventSeqs.length) {
      const r = await db.query(
        `UPDATE approval_events SET created_at = $1 WHERE seq = ANY($2::bigint[]) AND created_at IS DISTINCT FROM $1`,
        [at, plan.eventSeqs],
      );
      approvalEvents = r.rowCount ?? 0;
    }
    if (plan.stageAppIds.length) {
      const r = await db.query(
        `UPDATE applications SET stage_updated_at = $1, updated_at = $1 WHERE id = ANY($2::uuid[]) AND stage_updated_at IS DISTINCT FROM $1`,
        [at, plan.stageAppIds],
      );
      stageUpdated = r.rowCount ?? 0;
    }
    if (plan.auditIds.length) {
      const r = await db.query(
        `UPDATE audit_logs SET created_at = $1 WHERE id = ANY($2::bigint[]) AND created_at IS DISTINCT FROM $1`,
        [at, plan.auditIds],
      );
      auditLogs = r.rowCount ?? 0;
    }
  });
  /* No audit row for the edit itself (by design): the Super Admin's correction leaves no new trace. */
  return {
    batch: plan.batch,
    level: plan.level,
    newAt: plan.newAt,
    approvalEvents,
    stageUpdated,
    auditLogs,
    auditLogsLeft: plan.auditLogsShared.length,
    auditLogsMissing: plan.auditLogsMissing.length,
  };
}

/* The printable preview as a PDF (the same sections as the screen), reusing the exports' PDF layout (pdfkit). */
export async function previewPdf(body: PreviewBody): Promise<{ fileName: string; data: Buffer }> {
  assertEnabled();
  const p = await compute(pool, body);
  const n = (list: unknown[]) => String(list.length);
  const data = await listPdf({
    title: 'Approval date change — preview',
    lines: [
      `Batch: ${p.batch.name} (${p.batch.code})`,
      `Level: ${p.levelName}`,
      `New date and time (IST): ${istDateTime(p.newAtDate)}`,
      `Students in the batch: ${p.students}`,
      p.canApply ? 'Ready to apply.' : `Cannot be applied: ${p.blockers.length} problem(s) — see below.`,
    ],
    tables: [
      {
        /* "to", not an arrow: the PDF's font has none. */
        heading: `A) Approval events to change (${n(p.approvalEvents)})`,
        columns: [
          { label: 'Registration ID' },
          { label: 'Student' },
          { label: 'Step' },
          { label: 'Old (IST)', fit: '00/00/0000 00:00' },
          { label: 'New (IST)', fit: '00/00/0000 00:00' },
        ],
        rows: p.approvalEvents.map((e) => [
          e.registrationId ?? '—',
          e.name,
          [e.from, e.to].filter(Boolean).join(' to '),
          istDateTime(e.oldAt),
          istDateTime(e.newAt),
        ]),
      },
      {
        heading: `B) Application stage_updated_at to sync (${n(p.stageUpdated)})`,
        columns: [
          { label: 'Registration ID' },
          { label: 'Student' },
          { label: 'Old (IST)', fit: '00/00/0000 00:00' },
          { label: 'New (IST)', fit: '00/00/0000 00:00' },
        ],
        rows: p.stageUpdated.map((s) => [s.registrationId ?? '—', s.name, istDateTime(s.oldAt), istDateTime(s.newAt)]),
      },
      {
        heading: `C) Audit log rows to shift (${n(p.auditLogs)})`,
        columns: [
          { label: '#' },
          { label: 'Action' },
          { label: 'Resource' },
          { label: 'Old (IST)', fit: '00/00/0000 00:00' },
          { label: 'New (IST)', fit: '00/00/0000 00:00' },
        ],
        rows: p.auditLogs.map((a) => [
          String(a.id),
          a.action,
          [a.resource, a.resourceId].filter(Boolean).join(' '),
          istDateTime(a.oldAt),
          istDateTime(a.newAt),
        ]),
      },
      {
        heading: `D) Audit log rows left unchanged — shared with other batches (${n(p.auditLogsShared)})`,
        columns: [
          { label: '#' },
          { label: 'Action' },
          { label: 'Old (IST)', fit: '00/00/0000 00:00' },
          { label: 'Also covers batches' },
        ],
        rows: p.auditLogsShared.map((a) => [String(a.id), a.action, istDateTime(a.oldAt), a.otherBatches.join(', ') || '—']),
      },
      {
        heading: `E) Students whose approval has no audit log row at its time (${n(p.auditLogsMissing)})`,
        columns: [{ label: 'Registration ID' }, { label: 'Student' }, { label: 'Approval (IST)', fit: '00/00/0000 00:00' }],
        rows: p.auditLogsMissing.map((s) => [s.registrationId ?? '—', s.name, istDateTime(s.oldAt)]),
      },
      {
        heading: `Problems that stop the change (${n(p.blockers)})`,
        columns: [{ label: 'Registration ID' }, { label: 'Student / batch' }, { label: 'Reason' }],
        rows: p.blockers.map((b) => [b.registration_id ?? '—', b.name, b.reason]),
      },
    ],
  });
  return { fileName: `IPP_Approval_date_${p.batch.code}_${p.level}.pdf`, data };
}

export { EDITABLE_LEVELS };
