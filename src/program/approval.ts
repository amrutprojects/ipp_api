import { one, pool, rows, type Db } from '../db/pool';
import { STAGE_NAME, STAGE_STATUS, type ApprovalStage, type MoveAction, type StagePoint } from './constants';
import { OPEN_RETURN } from './returns';

/*
 * Cleared history (Clear History, migration 0015): the Auditor may clear the approval and rejection history of a form that is
 * back with them. The rows stay, marked cleared_at; every screen and rule below reads only the rows that are not cleared, so the
 * form goes on as if that history had not been (its next approval is a first one again). Exception: AUDITOR_APPROVED
 * (students.repository) still counts them, so a form the Auditor once approved can never be moved to the Trash.
 */

/*
 * The Auditor decided this form before: approved it and it was rejected back to the Auditor, or sent it back to the
 * candidate to correct (program/returns). The Auditor's next approval of it is then a second approval, which needs a reason
 * (a first approval does not). Cleared history does not count. Over applications `alias`.
 */
export const DECIDED_BY_AUDITOR = (alias = 'p') =>
  `(EXISTS (SELECT 1 FROM approval_events de WHERE de.application_id = ${alias}.id AND de.cleared_at IS NULL
      AND ((de.action = 'APPROVE' AND de.from_stage = 'AUDITOR') OR (de.action = 'REJECT' AND de.to_stage = 'AUDITOR')))
    OR EXISTS (SELECT 1 FROM application_returns dr WHERE dr.application_id = ${alias}.id AND dr.cleared_at IS NULL))`;

/* There is history that Clear History would clear: a move between stages, or a return to the candidate that was resubmitted. */
export const HAS_HISTORY = (alias = 'p') =>
  `(EXISTS (SELECT 1 FROM approval_events he WHERE he.application_id = ${alias}.id AND he.cleared_at IS NULL)
    OR EXISTS (SELECT 1 FROM application_returns hr WHERE hr.application_id = ${alias}.id AND hr.cleared_at IS NULL
                 AND hr.resubmitted_at IS NOT NULL))`;

/*
 * A submitted form's approval as the lists show it: its stage, the Auditor's approval, the latest event (who moved it where,
 * and a rejection's reason) and its batch. Over applications `p`.
 */
export const APPROVAL_JOINS = `
  LEFT JOIN panel_users apv ON apv.id = p.approved_by
  LEFT JOIN batches bt ON bt.id = p.batch_id AND bt.deleted_at IS NULL
  LEFT JOIN districts btd ON btd.id = bt.district_id
  LEFT JOIN LATERAL (
    SELECT e.action, e.from_stage, e.to_stage, e.reason, e.created_at, coalesce(e.actor_name, eu.name) AS by_name
    FROM approval_events e LEFT JOIN panel_users eu ON eu.id = e.panel_user_id
    WHERE e.application_id = p.id AND e.cleared_at IS NULL ORDER BY e.seq DESC LIMIT 1
  ) ev ON true`;

export const APPROVAL_COLUMNS = `p.approval_stage, p.stage_updated_at, p.approved_at, apv.name AS approved_by_name,
  ev.action AS last_action, ev.from_stage AS last_from, ev.to_stage AS last_to, ev.reason AS last_reason,
  ev.created_at AS last_at, ev.by_name AS last_by, bt.id AS batch_id, bt.name AS batch_name, p.registration_code AS approval_code,
  bt.district_id AS batch_district_id, btd.name AS batch_district, p.status AS approval_form_status,
  ${DECIDED_BY_AUDITOR('p')} AS decided_before, ${OPEN_RETURN('p')} AS with_candidate, ${HAS_HISTORY('p')} AS has_history`;

export interface ApprovalRow {
  approval_stage: ApprovalStage | null;
  stage_updated_at: Date | null;
  approved_at: Date | null;
  approved_by_name: string | null;
  last_action: MoveAction | null;
  last_from: StagePoint | null;
  last_to: StagePoint | null;
  last_reason: string | null;
  last_at: Date | null;
  last_by: string | null;
  batch_id: string | null;
  batch_name: string | null;
  batch_district_id: string | null;
  batch_district: string | null;
  approval_code: string | null;
  approval_form_status: string;
  decided_before: boolean;
  with_candidate: boolean;
  has_history: boolean;
}

const point = (s: StagePoint) => ({ stage: s, name: STAGE_NAME[s] });

/* ------------------------------------------------------------------------------------- Clear History and Change Batch: may they */

/* Why a form's history cannot be cleared, or its batch changed, now (the tooltip of the button, and the API's 409). */
export const NOT_NOW = {
  NOT_SUBMITTED: 'This application has not been submitted yet.',
  APPROVED: 'This application has final approval and is locked.',
  BATCH: 'This application is approved and waiting for a batch.',
  DIVISION: 'This application is currently under Divisional Officer approval.',
  COEP: 'This application is currently under COEP approval.',
  HEAD_OFFICE: 'This application is currently under Head Officer approval.',
  ADMIN: 'This application is currently under Super Admin approval.',
  WITH_CANDIDATE: 'This application is with the candidate for correction.',
  NOTHING_TO_CLEAR: 'There is no approval or rejection history to clear.',
  NOT_IN_BATCH: 'This application is not in a batch.',
} as const;

export interface Allowed {
  allowed: boolean;
  reason: string | null;
}
const allow = (reason: string | null): Allowed => ({ allowed: reason === null, reason });

export interface ActionState {
  status: string;
  approval_stage: ApprovalStage | null;
  batch_id: string | null;
  with_candidate: boolean;
  has_history: boolean;
}

/* Where the form is, as a reason not to touch it; null = it is with the Auditor (or the candidate), after its approval if any. */
function stageReason(s: ActionState): string | null {
  if (s.status !== 'SUBMITTED') return NOT_NOW.NOT_SUBMITTED;
  return s.approval_stage ? NOT_NOW[s.approval_stage] : null;
}

/*
 * Clear History: only while the form is with the Auditor (never at an officer's stage, never once finally approved), not while
 * it is with the candidate (their open return is what they correct), and only when there is history to clear.
 */
export const clearHistoryState = (s: ActionState): Allowed =>
  allow(stageReason(s) ?? (s.with_candidate ? NOT_NOW.WITH_CANDIDATE : s.has_history ? null : NOT_NOW.NOTHING_TO_CLEAR));

/* Change Batch: only a student in a batch who is back with the Auditor (sent back by the Divisional Officer), or with the candidate. */
export const changeBatchState = (s: ActionState): Allowed =>
  allow(stageReason(s) ?? (s.batch_id ? null : NOT_NOW.NOT_IN_BATCH));

export const approvalDto = (r: ApprovalRow) => {
  const state: ActionState = {
    status: r.approval_form_status,
    approval_stage: r.approval_stage,
    batch_id: r.batch_id,
    with_candidate: r.with_candidate,
    has_history: r.has_history,
  };
  return {
    /* null = with the Auditor (not approved yet, or sent back); BATCH = waiting for a batch. */
    stage: r.approval_stage,
    stage_label: r.approval_stage ? STAGE_STATUS[r.approval_stage] : null,
    stage_updated_at: r.stage_updated_at,
    /* The Auditor's latest approval. */
    approved_at: r.approved_at,
    approved_by: r.approved_by_name,
    /* The latest move that is not cleared: an approval to the next stage, or a rejection back one stage (with its reason). */
    last_event: r.last_action
      ? {
          action: r.last_action,
          from: point(r.last_from!),
          to: point(r.last_to!),
          reason: r.last_reason,
          by: r.last_by,
          at: r.last_at,
        }
      : null,
    /* Finally approved: the registration ID is the student's record. */
    register_id: r.approval_stage === 'APPROVED' ? r.approval_code : null,
    /* With the Auditor after a rejection or a return to the candidate (not cleared): approving it again needs a reason. */
    reason_required: r.approval_stage === null && r.decided_before,
    batch: r.batch_id
      ? { id: r.batch_id, name: r.batch_name, district_id: r.batch_district_id, district: r.batch_district }
      : null,
    /* What the Auditor may do now; the API checks it again on every change. */
    actions: { clear_history: clearHistoryState(state), change_batch: changeBatchState(state) },
  };
};

/* The state of one form for the checks above, locked by the caller's transaction when it has to be. */
export async function actionState(db: Db, applicationId: string): Promise<ActionState | null> {
  return one<ActionState>(
    `SELECT p.status, p.approval_stage, p.batch_id, ${OPEN_RETURN('p')} AS with_candidate, ${HAS_HISTORY('p')} AS has_history
     FROM applications p WHERE p.id = $1 AND p.deleted_at IS NULL`,
    [applicationId],
    db,
  );
}

/*
 * The rejection that brought the form back to the Auditor, while it is with them (or the candidate): the reason it has to be
 * corrected. Kept after Clear History: it is the active reason for the correction, not past history.
 */
export async function activeRejection(applicationId: string, db: Db = pool) {
  const e = await one<{
    action: MoveAction;
    from_stage: StagePoint;
    reason: string | null;
    by: string | null;
    role: string | null;
    created_at: Date;
  }>(
    `SELECT e.action, e.from_stage, e.reason, coalesce(e.actor_name, u.name) AS by, e.actor_role AS role, e.created_at
     FROM applications p
     JOIN LATERAL (SELECT * FROM approval_events x WHERE x.application_id = p.id ORDER BY x.seq DESC LIMIT 1) e ON true
     LEFT JOIN panel_users u ON u.id = e.panel_user_id
     WHERE p.id = $1 AND p.status = 'SUBMITTED' AND p.approval_stage IS NULL`,
    [applicationId],
    db,
  );
  if (e?.action !== 'REJECT' || !e.reason) return null;
  return { reason: e.reason, from: point(e.from_stage), by: e.by, role: e.role, at: e.created_at };
}

/* When the form's history was cleared and by whom, the latest first (ADMIN only). */
export const historyClearsOf = (applicationId: string, db: Db = pool) =>
  rows<{ at: Date; by: string }>(
    `SELECT created_at AS at, actor_name AS by FROM history_clears WHERE application_id = $1 ORDER BY seq DESC`,
    [applicationId],
    db,
  );

/* Every move of one application between stages that is not cleared, newest first. */
export async function approvalHistory(applicationId: string, db: Db = pool) {
  const events = await rows<{
    action: MoveAction;
    from_stage: StagePoint;
    to_stage: StagePoint;
    reason: string | null;
    by: string | null;
    role: string | null;
    created_at: Date;
  }>(
    `SELECT e.action, e.from_stage, e.to_stage, e.reason, coalesce(e.actor_name, u.name) AS by, e.actor_role AS role, e.created_at
     FROM approval_events e LEFT JOIN panel_users u ON u.id = e.panel_user_id
     WHERE e.application_id = $1 AND e.cleared_at IS NULL ORDER BY e.seq DESC`,
    [applicationId],
    db,
  );
  return events.map((e) => ({
    action: e.action,
    from: point(e.from_stage),
    to: point(e.to_stage),
    reason: e.reason,
    by: e.by,
    /* An officer's role in Sarthi; null = somebody of this panel. */
    role: e.role,
    at: e.created_at,
  }));
}

/* Where the students of each batch are now (AUDITOR = sent back to the Auditor), and how many were last sent back. */
export type BatchPlace = 'AUDITOR' | 'DIVISION' | 'COEP' | 'HEAD_OFFICE' | 'ADMIN' | 'APPROVED';
export interface BatchProgress {
  students: number;
  stages: Record<BatchPlace, number>;
  rejected: number;
}
export async function batchProgress(ids: string[], db: Db = pool): Promise<Map<string, BatchProgress>> {
  const out = new Map<string, BatchProgress>(
    ids.map((id) => [
      id,
      { students: 0, stages: { AUDITOR: 0, DIVISION: 0, COEP: 0, HEAD_OFFICE: 0, ADMIN: 0, APPROVED: 0 }, rejected: 0 },
    ]),
  );
  if (!ids.length) return out;
  const counts = await rows<{ batch_id: string; stage: BatchPlace; n: number; rejected: number }>(
    `SELECT p.batch_id, coalesce(p.approval_stage, 'AUDITOR') AS stage, count(*)::int AS n,
            (count(*) FILTER (WHERE ev.action = 'REJECT'))::int AS rejected
     FROM applications p
     LEFT JOIN LATERAL (SELECT e.action FROM approval_events e WHERE e.application_id = p.id AND e.cleared_at IS NULL
                        ORDER BY e.seq DESC LIMIT 1) ev ON true
     WHERE p.batch_id = ANY($1::uuid[]) AND p.deleted_at IS NULL GROUP BY 1, 2`,
    [ids],
    db,
  );
  for (const r of counts) {
    const b = out.get(r.batch_id)!;
    b.stages[r.stage] = r.n;
    b.students += r.n;
    b.rejected += r.rejected;
  }
  return out;
}

/* Records the move an officer made in Sarthi, at the time it was made (inside the transaction that repeats it here). */
export async function recordOfficerMove(
  db: Db,
  move: {
    applicationId: string;
    action: MoveAction;
    from: StagePoint;
    to: StagePoint;
    reason: string | null;
    by: { name: string; role: string };
    at: Date;
  },
): Promise<void> {
  await db.query(
    `INSERT INTO approval_events (application_id, action, from_stage, to_stage, reason, actor_kind, actor_name, actor_role, created_at)
     VALUES ($1, $2, $3, $4, $5, 'OFFICER', $6, $7, least($8::timestamptz, now()))`,
    [move.applicationId, move.action, move.from, move.to, move.reason, move.by.name, move.by.role, move.at],
  );
}

/* Records a move between stages by a panel user (inside the transaction that makes it). */
export async function recordMove(
  db: Db,
  move: {
    applicationId: string;
    action: 'APPROVE' | 'REJECT';
    from: StagePoint;
    to: StagePoint;
    reason?: string | null;
    by: { id: string; name: string };
  },
): Promise<void> {
  await db.query(
    `INSERT INTO approval_events (application_id, action, from_stage, to_stage, reason, actor_kind, panel_user_id, actor_name)
     VALUES ($1, $2, $3, $4, $5, 'PANEL', $6, $7)`,
    [move.applicationId, move.action, move.from, move.to, move.reason ?? null, move.by.id, move.by.name],
  );
}
