import { one, pool, rows, type Db } from '../../db/pool';
import { offset } from '../../lib/paging';
import { APPROVAL_COLUMNS, APPROVAL_JOINS, type ApprovalRow } from '../../program/approval';
import { STAGES, type ApprovalFilter, type FollowUpStatus, type Stage } from '../../program/constants';
import { DOCUMENT_COUNTS } from '../../program/document-checks';
import { OPEN_RETURN } from '../../program/returns';
import { educationalStatusSql, FILTER_COLUMNS, FILTER_JOINS, filterSql, type EducationalStatus, type FilterRow } from '../../program/filters';
import { centreSql, type Centres } from '../../program/scope';
import type { FinalShownAs } from '../../program/final-view';
import { studentName } from '../../program/student-name';
import { statusName } from './follow-ups.service';
import type { StudentListQuery } from './students.schemas';

/* The list's query with the panel user's centres (program/scope.ts). */
/* finalAs: what a final approved form is shown as to the user (program/final-view.ts); a filter by it finds those too. */
export type ScopedListQuery = StudentListQuery & { centres?: Centres; finalAs?: FinalShownAs };

/* The SQL of the student list and its counts, over student_accounts `a` and its application `p` (may be missing). */

const APPLICATION = `LEFT JOIN applications p ON p.account_id = a.id AND p.deleted_at IS NULL`;
const PEOPLE = `student_accounts a ${APPLICATION}`;
const NAME = studentName().full;

/*
 * How far each student got: the first that is true. An online sign-up with no form yet is VERIFIED whether or not its
 * OTP was verified: the panel shows no OTP since students no longer sign up online (the centre fills in their forms).
 */
const STAGE = `CASE
  WHEN p.status = 'SUBMITTED' THEN 'SUBMITTED'
  WHEN p.main_completed_at IS NOT NULL THEN 'MAIN_DONE'
  WHEN p.basic_completed_at IS NOT NULL THEN 'BASIC_DONE'
  WHEN a.added_at_centre THEN 'CENTRE_ADDED'
  ELSE 'VERIFIED' END`;

/*
 * With the Auditor; of those, sent back by the Divisional Officer: in a batch, since only the Divisional Officer's rejection
 * brings a student of a batch back to the Auditor (told by where the form is, not by its history, which may be cleared). A form
 * the Auditor sent back to the candidate is with the candidate until resubmitted (WITH_CANDIDATE).
 */
const AWAITING = `p.status = 'SUBMITTED' AND p.approval_stage IS NULL AND NOT ${OPEN_RETURN('p')}`;
const WITH_CANDIDATE = `p.status = 'SUBMITTED' AND p.approval_stage IS NULL AND ${OPEN_RETURN('p')}`;
const SENT_BACK = `p.batch_id IS NOT NULL`;

/*
 * Ever approved by the Auditor (over applications `p`): at a stage now, or approved before and sent back since. Such a record
 * can no longer be deleted (moved to the Trash), at any later stage either. Cleared history counts too (Clear History hides
 * it, it does not make the record deletable).
 */
export const AUDITOR_APPROVED = `coalesce(p.approval_stage IS NOT NULL OR p.approved_at IS NOT NULL OR EXISTS (
  SELECT 1 FROM approval_events e WHERE e.application_id = p.id AND e.action = 'APPROVE' AND e.from_stage = 'AUDITOR'), false)`;

/* A follow-up status is the one of the latest follow-up. */
const FOLLOW_UP = `(SELECT f.status FROM follow_ups f WHERE f.account_id = a.id ORDER BY f.seq DESC LIMIT 1)`;

function approvalSql(filter: ApprovalFilter, add: (v: unknown) => string, finalAs: FinalShownAs = 'APPROVED'): string {
  if (filter === 'AWAITING') return ` AND ${AWAITING}`;
  if (filter === 'RETURNED') return ` AND ${AWAITING} AND ${SENT_BACK}`;
  if (filter === 'WITH_CANDIDATE') return ` AND ${WITH_CANDIDATE}`;
  if (finalAs !== 'APPROVED' && filter === 'APPROVED') return ' AND false';
  if (finalAs !== 'APPROVED' && filter === finalAs) return ` AND p.approval_stage IN (${add(filter)}, 'APPROVED')`;
  return ` AND p.approval_stage = ${add(filter)}`;
}

const isStage = (v: string): v is Stage => v in STAGES;

function conditions(q: ScopedListQuery, params: unknown[]): string {
  const add = (v: unknown) => `$${params.push(v)}`;
  let where = filterSql(q, params);
  const at = q.application_stage;
  if (at && isStage(at)) where += ` AND ${STAGE} = ${add(at)}`;
  else if (at) where += approvalSql(at === 'AUDITOR' ? 'AWAITING' : at, add, q.finalAs);
  if (q.stage) where += ` AND ${STAGE} = ${add(q.stage)}`;
  if (q.approval) where += approvalSql(q.approval, add, q.finalAs);
  if (q.follow_up === 'NONE') where += ` AND NOT EXISTS (SELECT 1 FROM follow_ups f WHERE f.account_id = a.id)`;
  else if (q.follow_up) where += ` AND ${FOLLOW_UP} = ${add(q.follow_up)}`;
  return where;
}

export interface StudentRow extends ApprovalRow, FilterRow {
  id: string;
  full_name: string;
  email: string;
  mobile: string;
  stage: Stage;
  created_at: Date;
  verified_at: Date | null;
  last_login_at: Date | null;
  status: 'DRAFT' | 'SUBMITTED' | null;
  basic_completed_at: Date | null;
  main_completed_at: Date | null;
  submitted_at: Date | null;
  centre_id: string | null;
  registration_number: string | null;
  last_activity_at: Date;
  uploaded: number;
  verified: number;
  follow_up_status: FollowUpStatus | null;
  follow_up_label: string | null;
  follow_up_note: string | null;
  follow_up_at: Date | null;
  follow_up_by: string | null;
  /* Sent back to the candidate, not resubmitted yet (program/returns). */
  returned_at: Date | null;
  /* Ever approved by the Auditor: the record can no longer be deleted. */
  auditor_approved: boolean;
  /*
   * The student's batch (null: in none): its dates, whether it was started and ended, and whether every student in it is
   * final approved, for its execution status (the badge beside the name in the Applicants list).
   */
  batch_start_date: string | null;
  batch_end_date: string | null;
  batch_started_at: Date | null;
  batch_ended_at: Date | null;
  batch_ready: boolean;
}

/* By name (A–Z or Z–A; the same names newest first), or by when the account was created. */
function orderOf(q: StudentListQuery): string {
  const direction = q.sortOrder === 'ASC' ? 'ASC' : 'DESC';
  return q.sortBy === 'name' ? `lower(btrim(${NAME})) ${direction}, a.created_at DESC, a.id` : `a.created_at ${direction}, a.id`;
}

/* The rows of the accounts chosen in `page` (a CTE of their ids), each as the list shows it, in the list's order. */
const rowsOf = (order: string) => `
  SELECT a.id, ${NAME} AS full_name, a.email, a.mobile, ${STAGE} AS stage, a.created_at, a.verified_at, a.last_login_at,
         p.status, p.basic_completed_at, p.main_completed_at, p.submitted_at, a.centre_id, p.registration_number,
         greatest(a.created_at, a.verified_at, a.last_login_at, p.student_active_at) AS last_activity_at,
         dc.uploaded, dc.verified,
         fu.status AS follow_up_status, ${statusName('fu.status')} AS follow_up_label, fu.note AS follow_up_note, fu.created_at AS follow_up_at, fu.by AS follow_up_by,
         ${FILTER_COLUMNS}, ${APPROVAL_COLUMNS},
         (SELECT r.created_at FROM application_returns r WHERE r.application_id = p.id AND r.resubmitted_at IS NULL)
           AS returned_at,
         ${AUDITOR_APPROVED} AS auditor_approved,
         bt.start_date AS batch_start_date, bt.end_date AS batch_end_date, bt.started_at AS batch_started_at,
         bt.ended_at AS batch_ended_at,
         (bt.id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM applications m WHERE m.batch_id = bt.id AND m.deleted_at IS NULL
                                            AND m.approval_stage IS DISTINCT FROM 'APPROVED')) AS batch_ready
  FROM page JOIN student_accounts a ON a.id = page.id ${APPLICATION}
  ${FILTER_JOINS}${APPROVAL_JOINS}${DOCUMENT_COUNTS}
  LEFT JOIN LATERAL (
    SELECT f.status, f.note, f.created_at, u.name AS by
    FROM follow_ups f LEFT JOIN panel_users u ON u.id = f.panel_user_id
    WHERE f.account_id = a.id ORDER BY f.seq DESC LIMIT 1
  ) fu ON true
  ORDER BY ${order}`;

/*
 * One page of students, and how many there are. The page's accounts are chosen first; everything else is read for them alone,
 * so a page far down the list costs no more than the first.
 */
export async function findStudents(q: ScopedListQuery, trash = false): Promise<{ items: StudentRow[]; total: number }> {
  const params: unknown[] = [];
  const where = conditions(q, params);
  const trashCondition = trash ? 'a.manage_deleted_at IS NOT NULL' : 'a.manage_deleted_at IS NULL';
  const order = orderOf(q);
  const pageParams = [...params];
  const limit = `LIMIT $${pageParams.push(q.limit)} OFFSET $${pageParams.push(offset(q))}`;
  const [count, items] = await Promise.all([
    one<{ total: number }>(`SELECT count(*)::int AS total FROM ${PEOPLE} WHERE a.deleted_at IS NULL AND ${trashCondition}${where}`, params),
    rows<StudentRow>(
      `WITH page AS MATERIALIZED (
         SELECT a.id FROM ${PEOPLE} WHERE a.deleted_at IS NULL AND ${trashCondition}${where} ORDER BY ${order} ${limit}
       )${rowsOf(order)}`,
      pageParams,
    ),
  ]);
  return { items, total: count!.total };
}

/*
 * Every student of the list that the search and filters keep, each once, in the list's order: what the list shows over all its
 * pages (the Excel and PDF exports of the list). trash: the Trash's instead.
 */
export async function allStudents(q: ScopedListQuery, db: Db = pool, trash = false): Promise<StudentRow[]> {
  const params: unknown[] = [];
  const where = conditions(q, params);
  const trashCondition = trash ? 'a.manage_deleted_at IS NOT NULL' : 'a.manage_deleted_at IS NULL';
  return rows<StudentRow>(
    `WITH page AS MATERIALIZED (
       SELECT a.id FROM ${PEOPLE} WHERE a.deleted_at IS NULL AND ${trashCondition}${where}
     )${rowsOf(orderOf(q))}`,
    params,
    db,
  );
}

export interface SummaryRow {
  stage: Stage;
  follow_up: FollowUpStatus | 'NONE';
  /* null = not submitted. */
  approval: ApprovalFilter | null;
  n: number;
}

/* Every student of the centres (of one Educational Status, when given), counted by stage, follow-up status and approval together. */
export function countStudents(centres: Centres, educational?: EducationalStatus) {
  const params: unknown[] = [];
  return rows<SummaryRow>(
    `SELECT ${STAGE} AS stage, coalesce(fu.status, 'NONE') AS follow_up,
            CASE WHEN p.status = 'SUBMITTED' THEN
              coalesce(p.approval_stage, CASE WHEN ${OPEN_RETURN('p')} THEN 'WITH_CANDIDATE'
                WHEN ${SENT_BACK} THEN 'RETURNED' ELSE 'AWAITING' END) END AS approval,
            count(*)::int AS n
     FROM ${PEOPLE}
     LEFT JOIN (SELECT DISTINCT ON (account_id) account_id, status FROM follow_ups ORDER BY account_id, seq DESC) fu
       ON fu.account_id = a.id
     WHERE a.deleted_at IS NULL AND a.manage_deleted_at IS NULL${centreSql(centres, 'a.centre_id', params)}${educationalStatusSql(educational, params)}
     GROUP BY 1, 2, 3`,
    params,
  );
}
