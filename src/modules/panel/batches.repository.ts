import { centreSql, type Centres } from '../../program/scope';
import { env } from '../../config/env';
import { today } from '../../lib/dates';
import { one, pool, rows, type Db } from '../../db/pool';
import type { FinalShownAs } from '../../program/final-view';
import { contains, offset } from '../../lib/paging';
import { APPROVAL_COLUMNS, APPROVAL_JOINS, type ApprovalRow } from '../../program/approval';
import type { ApprovalStage, DeliveryMode } from '../../program/constants';
import { DOCUMENT_COUNTS, type DocumentCounts } from '../../program/document-checks';
import { FILTER_COLUMNS, FILTER_JOINS, type FilterRow } from '../../program/filters';
import { studentName } from '../../program/student-name';
import type { BatchListQuery } from './batches.schemas';

/* The SQL of the batches and their students. */

export interface BatchRow {
  id: string;
  code: string;
  name: string;
  centre_id: string;
  centre_name: string;
  centre_code: string;
  district_id: string;
  district_name: string;
  size: number;
  start_date: string | null;
  end_date: string | null;
  delivery_mode: DeliveryMode;
  technology_id: string | null;
  technology_code: string | null;
  technology_name: string | null;
  other_centre: number;
  created_at: Date;
  created_by: string | null;
  updated_at: Date;
  updated_by: string | null;
  /* When the batch started and ended (null = not yet), and who gave it. */
  started_at: Date | null;
  started_by: string | null;
  ended_at: Date | null;
  ended_by: string | null;
}

const FROM = `FROM batches b
  JOIN centres c ON c.id = b.centre_id
  JOIN districts d ON d.id = b.district_id
  LEFT JOIN program_options t ON t.id = b.technology_id
  LEFT JOIN panel_users cu ON cu.id = b.created_by
  LEFT JOIN panel_users uu ON uu.id = b.updated_by
  LEFT JOIN panel_users su ON su.id = b.started_by
  LEFT JOIN panel_users eu ON eu.id = b.ended_by
  WHERE b.deleted_at IS NULL`;

const SELECT = `SELECT b.id, b.code, b.name, b.centre_id, c.name AS centre_name, c.code AS centre_code,
    b.district_id, d.name AS district_name, b.size, b.start_date, b.end_date, b.delivery_mode,
    b.technology_id, t.code AS technology_code, t.name_en AS technology_name,
    (SELECT count(*)::int FROM applications p
     WHERE p.batch_id = b.id AND p.deleted_at IS NULL AND p.centre_id IS DISTINCT FROM b.centre_id) AS other_centre,
    b.created_at, cu.name AS created_by, b.updated_at, uu.name AS updated_by,
    b.started_at, su.name AS started_by, b.ended_at, eu.name AS ended_by
  ${FROM}`;

/* The students in the batch now, and the last move of one (its rejection: sent back to the Auditor). */
const MEMBERS = `FROM applications p WHERE p.batch_id = b.id AND p.deleted_at IS NULL`;
const LAST_MOVE = `(SELECT e.action FROM approval_events e WHERE e.application_id = p.id AND e.cleared_at IS NULL
                    ORDER BY e.seq DESC LIMIT 1)`;
/* Every student in it now is final approved (at least one): it may start (batches.service.ts runDto). */
const ALL_APPROVED = `(EXISTS (SELECT 1 ${MEMBERS}) AND NOT EXISTS (SELECT 1 ${MEMBERS} AND p.approval_stage IS DISTINCT FROM 'APPROVED'))`;
/*
 * The batch's execution status on a day (`day`, `zone`: SQL values), by the rule of batches.service.ts executionStatus; a
 * started batch may be ended from its end date, else the day after its start date, else the day it was started (endsFrom).
 */
const executionSql = (day: string, zone: string) => `CASE
    WHEN b.ended_at IS NOT NULL THEN 'ENDED'
    WHEN b.started_at IS NULL THEN CASE WHEN ${ALL_APPROVED} THEN 'READY' ELSE 'NOT_STARTED' END
    WHEN b.start_date > ${day} THEN 'SCHEDULED'
    WHEN ${day} >= coalesce(b.end_date, b.start_date + 1, (b.started_at AT TIME ZONE ${zone})::date) THEN 'END_DUE'
    ELSE 'ONGOING' END`;

/*
 * The batches of the user's centres (program/scope.ts), searched and filtered (batches.schemas.ts batchListQuery). `as` = what
 * final approval is shown as to the user (program/final-view.ts): one who does not see it finds the final approved with the
 * last officer level, as the list shows them.
 */
export async function findBatches(
  q: BatchListQuery,
  centres: Centres,
  as: FinalShownAs = 'APPROVED',
): Promise<{ items: BatchRow[]; total: number }> {
  const params: unknown[] = [];
  const add = (v: unknown) => `$${params.push(v)}`;
  let where = centreSql(centres, 'b.centre_id', params);
  if (q.search) {
    const n = add(contains(q.search));
    where += ` AND (b.name ILIKE ${n} OR b.code ILIKE ${n} OR c.name ILIKE ${n} OR c.code ILIKE ${n} OR d.name ILIKE ${n})`;
  }
  if (q.centre_id) where += ` AND b.centre_id = ${add(q.centre_id)}`;
  if (q.district_id) where += ` AND b.district_id = ${add(q.district_id)}`;
  if (q.technology_id) where += ` AND b.technology_id = ${add(q.technology_id)}`;
  if (q.delivery_mode) where += ` AND b.delivery_mode = ${add(q.delivery_mode)}`;
  if (q.status) where += ` AND (${executionSql(`${add(today())}::date`, add(env.APP_TIMEZONE))}) = ${add(q.status)}`;
  if (q.capacity) where += ` AND (SELECT count(*) ${MEMBERS}) ${q.capacity === 'COMPLETE' ? '>=' : '<'} b.size`;
  if (q.place) {
    /* Not shown final approval: "Final approved" is not a choice, and the last officer level holds them too. */
    const folded = as !== 'APPROVED' && (q.place === as || q.place === 'APPROVED');
    const places = folded ? [as, 'APPROVED'] : [q.place];
    where += ` AND EXISTS (SELECT 1 ${MEMBERS} AND coalesce(p.approval_stage, 'AUDITOR') = ANY(${add(places)}::text[]))`;
  }
  if (q.rejected) where += ` AND ${q.rejected === 'YES' ? '' : 'NOT '}EXISTS (SELECT 1 ${MEMBERS} AND ${LAST_MOVE} = 'REJECT')`;
  /* From the start of the first day to the end of the last one, where the program is run. */
  if (q.created_from || q.created_to) {
    const zone = add(env.APP_TIMEZONE);
    if (q.created_from) where += ` AND b.created_at >= (${add(q.created_from)}::date)::timestamp AT TIME ZONE ${zone}`;
    if (q.created_to) where += ` AND b.created_at < (${add(q.created_to)}::date + 1)::timestamp AT TIME ZONE ${zone}`;
  }
  if (q.start_from) where += ` AND b.start_date >= ${add(q.start_from)}::date`;
  if (q.start_to) where += ` AND b.start_date <= ${add(q.start_to)}::date`;
  const order = `${q.sortBy === 'name' ? 'lower(b.name)' : 'b.created_at'} ${q.sortOrder === 'ASC' ? 'ASC' : 'DESC'}, b.id`;
  const pageParams = [...params];
  const limit = `LIMIT $${pageParams.push(q.limit)} OFFSET $${pageParams.push(offset(q))}`;
  const [count, items] = await Promise.all([
    one<{ total: number }>(`SELECT count(*)::int AS total ${FROM}${where}`, params),
    rows<BatchRow>(`${SELECT}${where} ORDER BY ${order} ${limit}`, pageParams),
  ]);
  return { items, total: count!.total };
}

export const findBatch = (id: string, db: Db = pool) => one<BatchRow>(`${SELECT} AND b.id = $1`, [id], db);

/* The batch, locked; null = there is none. */
export const lockBatch = (id: string, db: Db) =>
  one<{ id: string }>(`SELECT id FROM batches WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id], db);

const NAME = studentName();

export interface MemberRow extends FilterRow, ApprovalRow {
  id: string;
  full_name: string;
  email: string;
  mobile: string;
  centre_id: string | null;
  technology: string | null;
}

/* The students of a batch, by name. */
export const findMembers = (batchId: string, db: Db = pool) =>
  rows<MemberRow>(
    `SELECT a.id, ${NAME.full} AS full_name, a.email, a.mobile, p.centre_id, p.data ->> 'technology' AS technology,
            ${FILTER_COLUMNS}, ${APPROVAL_COLUMNS}
     FROM applications p JOIN student_accounts a ON a.id = p.account_id AND a.deleted_at IS NULL
     ${FILTER_JOINS}${APPROVAL_JOINS}
     WHERE p.batch_id = $1 AND p.deleted_at IS NULL ORDER BY ${NAME.first}, ${NAME.last}, a.id`,
    [batchId],
    db,
  );

export interface CandidateRow extends DocumentCounts {
  id: string;
  full_name: string;
  /* null = the form is not submitted. */
  registration_code: string | null;
  /* The student's centre (student_accounts.centre_id). */
  centre_id: string | null;
  approval_stage: ApprovalStage | null;
  batch_id: string | null;
  /* null = the form has none. */
  district_id: string | null;
  district: string | null;
}

/* The forms of the students selected for a batch, locked in one order, then read as they are. */
export async function lockCandidates(accountIds: string[], db: Db): Promise<CandidateRow[]> {
  const locked = await rows<{ id: string }>(
    `SELECT p.id FROM applications p JOIN student_accounts a ON a.id = p.account_id AND a.deleted_at IS NULL
     WHERE p.account_id = ANY($1::uuid[]) AND p.deleted_at IS NULL ORDER BY p.id FOR UPDATE OF p`,
    [accountIds],
    db,
  );
  return rows<CandidateRow>(
    `SELECT p.id, ${NAME.full} AS full_name, p.registration_code, a.centre_id, p.approval_stage, p.batch_id,
            dd.id AS district_id, dd.name AS district, dc.uploaded, dc.verified
     FROM applications p JOIN student_accounts a ON a.id = p.account_id LEFT JOIN districts dd ON dd.id = p.district_id${DOCUMENT_COUNTS}
     WHERE p.id = ANY($1::uuid[])`,
    [locked.map((p) => p.id)],
    db,
  );
}
