import { pool, type Db } from '../../db/pool';
import { contains } from '../../lib/paging';
import {
  aboveSql,
  BATCHES,
  belowSql,
  canDecideSql,
  FORMS,
  SHOWN_SQL,
  SqlParams,
  STAGES,
  stagesPast,
  visibleSql,
  type BatchStatus,
  type Level,
  type OfficerAccess,
  type OfficerEvent,
  type Stage,
} from './officer.access';
import { APPLICATION_VIEWS, type ApplicationView, type ListApplicationsQuery, type ListBatchesQuery } from './officer.schemas';

/*
 * Reads of the officers' screens, ported from Sarthi (ipp-approvals.repository.ts) onto IPP's tables (officer.access.ts
 * FORMS and BATCHES). Every query goes through the conditions of officer.access.ts: what a user may not see is not
 * selected, whatever id they ask for. An event the Auditor cleared (cleared_at) is read by nothing.
 */
const query = async <T>(sql: string, params: unknown[], db: Db = pool): Promise<T[]> =>
  (await db.query(sql, params)).rows as T[];

export interface EventRow {
  event: OfficerEvent;
  from: Stage | null;
  to: Stage;
  reason: string | null;
  by: string;
  role: string | null;
  at: Date | string;
}

export interface ApplicationListRow {
  id: string;
  registrationId: string;
  registrationNumber: string | null;
  name: string;
  mobile: string;
  email: string;
  category: string | null;
  centre: string | null;
  technology: string | null;
  stage: Stage;
  stageUpdatedAt: Date;
  uploaded: number;
  verified: number;
  batchId: string;
  batchCode: string;
  batchName: string;
  batchCentreCode: string;
  batchCentreName: string;
  districtId: string;
  districtName: string;
  lastEvent: EventRow | null;
  canDecide: boolean;
  decidedHere: boolean;
}

export interface BatchListRow {
  id: string;
  code: string;
  name: string;
  size: number;
  districtId: string;
  districtName: string;
  centreCode: string;
  centreName: string;
  startDate: string | null;
  endDate: string | null;
  deliveryMode: 'OFFLINE' | 'ONLINE' | 'BLENDED';
  technologyName: string | null;
  sentBy: string | null;
  receivedAt: Date;
  status: BatchStatus;
  startedAt: Date | null;
  endedAt: Date | null;
  students: number;
  toDecide: number;
  stages: Record<Stage, number>;
}

const FROM = `
  FROM ${FORMS} a
  JOIN ${BATCHES} b ON b.id = a."batchId"
  JOIN districts d ON d.id = b."districtId"`;

/* The course of a form: its batch's technology, as the dashboards group it. */
const COURSE = `coalesce(nullif(btrim(b."technologyName"), ''), 'Course not set')`;

/*
 * The history as Sarthi showed it, from IPP's approval_events (`e`): the Auditor sending a new batch = RECEIVED, the Auditor
 * approving a form sent back = RESUBMITTED, an officer's APPROVE / REJECT / MOVE = APPROVED / REJECTED / MOVED. The
 * Auditor's own steps before a batch (to BATCH, back from BATCH) are not the officers' history.
 */
const EVENT_NAME = `(CASE
  WHEN e.from_stage = 'BATCH' THEN 'RECEIVED'
  WHEN e.from_stage = 'AUDITOR' THEN 'RESUBMITTED'
  WHEN e.action = 'APPROVE' THEN 'APPROVED'
  WHEN e.action = 'REJECT' THEN 'REJECTED'
  ELSE 'MOVED' END)`;
const OFFICERS_EVENT = `e.cleared_at IS NULL AND e.to_stage <> 'BATCH' AND NOT (e.from_stage = 'AUDITOR' AND e.to_stage = 'AUDITOR')`;
const sarthiStage = (c: string) => `(CASE ${c} WHEN 'ADMIN' THEN 'SUPER_ADMIN' WHEN 'BATCH' THEN 'AUDITOR' ELSE ${c} END)`;
const EVENT_COLUMNS = `${EVENT_NAME} AS "event",
  CASE WHEN e.from_stage IN ('AUDITOR', 'BATCH') THEN 'AUDITOR' ELSE ${sarthiStage('e.from_stage')} END AS "from",
  ${sarthiStage('e.to_stage')} AS "to", e.reason,
  coalesce(e.actor_name, pu.name, 'IPP') AS "by",
  coalesce(e.actor_role, CASE WHEN e.from_stage IN ('AUDITOR', 'BATCH') THEN 'IPP Auditor' END) AS "role", e.created_at AS "at"`;
const EVENTS_OF = (application: string) => `FROM approval_events e LEFT JOIN panel_users pu ON pu.id = e.panel_user_id
  WHERE e.application_id = ${application} AND ${OFFICERS_EVENT}`;

/* The level the form is at decided it before: approving it now is a second approval, which needs a reason. */
export const DECIDED_HERE = `EXISTS (SELECT 1 FROM approval_events de WHERE de.application_id = a.id AND de.cleared_at IS NULL
  AND de.action IN ('APPROVE', 'REJECT') AND de.from_stage = a."dbStage")`;

const ROW = `
  a.id, a."registrationId", a."registrationNumber", a."name", a.mobile, a.email, a.category, a.centre, a.technology,
  a.stage, a."stageUpdatedAt", b.id AS "batchId", b.code AS "batchCode", b.name AS "batchName",
  b."centreCode" AS "batchCentreCode", b."centreName" AS "batchCentreName", d.id AS "districtId", d.name AS "districtName",
  (SELECT count(*)::int FROM application_files f WHERE f.application_id = a.id) AS "uploaded",
  (SELECT count(*)::int FROM document_checks k WHERE k.application_id = a.id AND k.verified_at IS NOT NULL) AS "verified",
  (SELECT jsonb_build_object('event', x."event", 'from', x."from", 'to', x."to", 'reason', x.reason, 'by', x."by", 'role', x."role", 'at', x."at")
     FROM (SELECT ${EVENT_COLUMNS} ${EVENTS_OF('a.id')} ORDER BY e.seq DESC LIMIT 1) x) AS "lastEvent",
  ${DECIDED_HERE} AS "decidedHere"`;

const APPLICATION_SORT = { stageUpdatedAt: 'a."stageUpdatedAt"', name: 'lower(a."name")', registrationId: 'a."registrationId"' } as const;
const BATCH_SORT = { receivedAt: 'b."receivedAt"', name: 'lower(b.name)' } as const;

function viewSql(access: OfficerAccess, view: ApplicationView, p: SqlParams): string {
  switch (view) {
    case 'TO_DECIDE':
      return canDecideSql(access, p);
    case 'SENT_ON':
      return `(${visibleSql(access, p)} AND ${aboveSql(access, p)})`;
    case 'SENT_BACK':
      return `(${visibleSql(access, p)} AND ${belowSql(access, p)} AND a."stageEvent" = 'REJECT')`;
    case 'ALL':
      return visibleSql(access, p);
  }
}

export const officerRepository = {
  async listApplications(access: OfficerAccess, q: ListApplicationsQuery): Promise<{ items: ApplicationListRow[]; total: number }> {
    const p = new SqlParams();
    const where = [viewSql(access, q.view, p)];
    if (q.stage) where.push(`a.stage = ${p.add(q.stage)}`);
    if (q.past) where.push(`a.stage = ANY(${p.add(stagesPast(q.past))}::varchar[])`);
    if (q.batchStatus) where.push(`b.status = ${p.add(q.batchStatus)}`);
    if (q.course) where.push(`${COURSE} = ${p.add(q.course)}`);
    if (q.batchId) where.push(`a."batchId" = ${p.add(q.batchId)}::uuid`);
    if (q.districtId) where.push(`b."districtId" = ${p.add(q.districtId)}::uuid`);
    if (q.centreCode) where.push(`b."centreCode" = ${p.add(q.centreCode)}`);
    if (q.search) {
      const term = p.add(contains(q.search));
      where.push(`(a."name" ILIKE ${term} OR a."registrationId" ILIKE ${term} OR a.mobile ILIKE ${term} OR a.email ILIKE ${term})`);
    }
    const condition = `${FROM} WHERE ${where.join(' AND ')}`;
    const [{ total }] = await query<{ total: number }>(`SELECT count(*)::int AS total ${condition}`, [...p.values]);
    if (!total) return { items: [], total };
    const canDecide = canDecideSql(access, p);
    const items = await query<ApplicationListRow>(
      `SELECT ${ROW}, ${canDecide} AS "canDecide" ${condition}
        ORDER BY ${APPLICATION_SORT[q.sortBy]} ${q.sortOrder}, a."registrationId" ${q.sortOrder}, a.id ${q.sortOrder}
        LIMIT ${p.add(q.limit)} OFFSET ${p.add((q.page - 1) * q.limit)}`,
      p.values,
    );
    return { items, total };
  },

  async findApplication(access: OfficerAccess, id: string): Promise<ApplicationListRow | null> {
    const p = new SqlParams();
    const [row] = await query<ApplicationListRow>(
      `SELECT ${ROW}, ${canDecideSql(access, p)} AS "canDecide" ${FROM} WHERE a.id = ${p.add(id)}::uuid AND ${visibleSql(access, p)}`,
      p.values,
    );
    return row ?? null;
  },

  async isVisible(access: OfficerAccess, id: string, db: Db = pool): Promise<boolean> {
    const p = new SqlParams();
    const found = await query(`SELECT 1 ${FROM} WHERE a.id = ${p.add(id)}::uuid AND ${visibleSql(access, p)}`, p.values, db);
    return found.length > 0;
  },

  /* Newest first. */
  history(id: string): Promise<EventRow[]> {
    return query<EventRow>(`SELECT ${EVENT_COLUMNS} ${EVENTS_OF('$1')} ORDER BY e.seq DESC`, [id]);
  },

  async counts(
    access: OfficerAccess,
  ): Promise<{ stages: Record<Stage, number>; toDecide: number; sentBack: number; views: Record<ApplicationView, number> }> {
    const p = new SqlParams();
    const found = await query<{ stage: Stage; n: number; toDecide: number; sentBack: number } & Record<ApplicationView, number>>(
      `SELECT a.stage, count(*)::int AS n, count(*) FILTER (WHERE ${canDecideSql(access, p)})::int AS "toDecide",
              count(*) FILTER (WHERE a."stageEvent" = 'REJECT' AND ${canDecideSql(access, p)})::int AS "sentBack",
              ${APPLICATION_VIEWS.map((v) => `count(*) FILTER (WHERE ${viewSql(access, v, p)})::int AS "${v}"`).join(', ')}
         ${FROM} WHERE ${visibleSql(access, p)} GROUP BY a.stage`,
      p.values,
    );
    const stages = Object.fromEntries(STAGES.map((s) => [s, 0])) as Record<Stage, number>;
    const views = Object.fromEntries(APPLICATION_VIEWS.map((v) => [v, 0])) as Record<ApplicationView, number>;
    let toDecide = 0;
    let sentBack = 0;
    for (const r of found) {
      stages[r.stage] = r.n;
      toDecide += r.toDecide;
      sentBack += r.sentBack;
      for (const v of APPLICATION_VIEWS) views[v] += r[v];
    }
    return { stages, toDecide, sentBack, views };
  },

  async listBatches(access: OfficerAccess, q: ListBatchesQuery): Promise<{ items: BatchListRow[]; total: number }> {
    const p = new SqlParams();
    const from = batchesSql(access, p);
    const where = ['true'];
    if (q.status) where.push(`b.status = ${p.add(q.status)}`);
    if (q.districtId) where.push(`b."districtId" = ${p.add(q.districtId)}::uuid`);
    if (q.centreCode) where.push(`b."centreCode" = ${p.add(q.centreCode)}`);
    if (q.search) {
      const term = p.add(contains(q.search));
      where.push(`(b.code ILIKE ${term} OR b.name ILIKE ${term} OR b."centreName" ILIKE ${term} OR b."centreCode" ILIKE ${term})`);
    }
    const condition = `${from} WHERE ${where.join(' AND ')}`;
    const [{ total }] = await query<{ total: number }>(`SELECT count(*)::int AS total ${condition}`, [...p.values]);
    if (!total) return { items: [], total };
    const items = await query<BatchListRow>(
      `SELECT ${BATCH} ${condition}
        ORDER BY ${BATCH_SORT[q.sortBy]} ${q.sortOrder}, b.id ${q.sortOrder}
        LIMIT ${p.add(q.limit)} OFFSET ${p.add((q.page - 1) * q.limit)}`,
      p.values,
    );
    return { items, total };
  },

  async findBatch(access: OfficerAccess, id: string): Promise<BatchListRow | null> {
    const p = new SqlParams();
    const from = batchesSql(access, p);
    const [row] = await query<BatchListRow>(`SELECT ${BATCH} ${from} WHERE b.id = ${p.add(id)}::uuid`, p.values);
    return row ?? null;
  },

  async isBatchVisible(access: OfficerAccess, batchId: string, db: Db = pool): Promise<boolean> {
    const p = new SqlParams();
    const found = await query(
      `SELECT 1 ${FROM} WHERE a."batchId" = ${p.add(batchId)}::uuid AND ${visibleSql(access, p)} LIMIT 1`,
      p.values,
      db,
    );
    return found.length > 0;
  },

  /*
   * The forms that are the user's to decide now, locked until the transaction ends (in id order). A second officer waits
   * here and then finds the stage changed: the conditions are read again after the lock.
   */
  async lockDecidable(
    db: Db,
    access: OfficerAccess,
    which: { ids: string[] } | { batchId: string },
  ): Promise<{ id: string; stage: Level; decidedHere: boolean }[]> {
    const filter =
      'ids' in which ? `p.id = ANY($1::uuid[])` : `p.batch_id = $1::uuid`;
    /* Lock first, then read them as they are now. */
    const locked = await query<{ id: string }>(
      `SELECT p.id FROM applications p WHERE ${filter} AND p.deleted_at IS NULL AND p.batch_id IS NOT NULL ORDER BY p.id FOR UPDATE`,
      ['ids' in which ? which.ids : which.batchId],
      db,
    );
    if (!locked.length) return [];
    const p = new SqlParams();
    const ids = p.add(locked.map((l) => l.id));
    return query<{ id: string; stage: Level; decidedHere: boolean }>(
      `SELECT a.id, a.stage, ${DECIDED_HERE} AS "decidedHere" ${FROM}
        WHERE a.id = ANY(${ids}::uuid[]) AND ${canDecideSql(access, p)} ORDER BY a.id`,
      p.values,
      db,
    );
  },

  activeDistricts(): Promise<{ id: string; name: string; code: string }[]> {
    return query(
      `SELECT id, name, code FROM districts WHERE deleted_at IS NULL AND is_active ORDER BY lower(name), id`,
      [],
    );
  },

  centres(): Promise<{ code: string; name: string }[]> {
    return query(
      /* Every active centre, with a batch yet or not; a switched-off or deleted one only while it still has a batch. */
      `SELECT c.code, c.name FROM centres c
        WHERE (c.is_active AND c.deleted_at IS NULL)
           OR EXISTS (SELECT 1 FROM batches b WHERE b.centre_id = c.id AND b.deleted_at IS NULL)
        ORDER BY lower(c.name), c.code`,
      [],
    );
  },

  districtsOf(userId: string, db: Db = pool): Promise<{ id: string; name: string }[]> {
    return query(
      `SELECT d.id, d.name FROM panel_user_districts ud JOIN districts d ON d.id = ud.district_id
        WHERE ud.user_id = $1 ORDER BY lower(d.name), d.id`,
      [userId],
      db,
    );
  },
};

/* A batch is seen when one of its forms is; the numbers count the forms the user sees. */
function batchesSql(access: OfficerAccess, p: SqlParams): string {
  const perStage = STAGES.map((s) => `'${s}', count(*) FILTER (WHERE a.stage = '${s}')`).join(', ');
  return `
    FROM ${BATCHES} b
    JOIN districts d ON d.id = b."districtId"
    JOIN LATERAL (
      SELECT count(*)::int AS students, count(*) FILTER (WHERE ${canDecideSql(access, p)})::int AS "toDecide",
             jsonb_build_object(${perStage}) AS stages
        FROM ${FORMS} a WHERE a."batchId" = b.id AND ${visibleSql(access, p)}
    ) x ON x.students > 0`;
}

const BATCH = `
  b.id, b.code, b.name, b.size, d.id AS "districtId", d.name AS "districtName", b."centreCode", b."centreName",
  to_char(b."startDate", 'YYYY-MM-DD') AS "startDate", to_char(b."endDate", 'YYYY-MM-DD') AS "endDate", b."deliveryMode",
  b."technologyName", b."sentBy", b."receivedAt", b.status, b."startedAt", b."endedAt", x.students, x."toDecide", x.stages`;

export interface DashboardRow {
  pipeline: { received: number; auditorApproved: number; divisionApproved: number; coepApproved: number; finalApproved: number };
  batches: { total: number; ongoing: number; ended: number };
  inTraining: number;
  courses: { name: string; applications: number; enrolled: number }[];
  centres: { code: string; name: string; applications: number; enrolled: number; batches: number }[];
  open: DashboardRow['pipeline'] & { inTraining: number; batches: number; ongoing: number; ended: number };
}
type FormFigure = keyof DashboardRow['pipeline'] | 'inTraining';
export interface DashboardScope {
  districtIds: readonly string[] | null;
  centreCode: string | null;
}

/* The dashboards' figures, as Sarthi counted them (ipp-approvals.repository.ts dashboardFigures). Counts only, no person. */
export async function dashboardFigures(access: OfficerAccess, { districtIds, centreCode }: DashboardScope): Promise<DashboardRow> {
  const inScope = (p: SqlParams) => {
    const conditions: string[] = [];
    if (districtIds) conditions.push(`b."districtId" = ANY(${p.add(districtIds)}::uuid[])`);
    if (centreCode) conditions.push(`b."centreCode" = ${p.add(centreCode)}`);
    return conditions.length ? conditions.join(' AND ') : 'true';
  };
  const shownForms = (p: SqlParams) => `${FROM} WHERE ${inScope(p)} AND ${SHOWN_SQL}`;
  const ongoing = `b.status = 'ONGOING'`;
  const ended = `b.status = 'ENDED'`;
  const run = <T>(build: (p: SqlParams) => string): Promise<T[]> => {
    const p = new SqlParams();
    const sql = build(p);
    return query<T>(sql, p.values);
  };
  const inStages = (stages: readonly Stage[]) => `a.stage IN (${stages.map((s) => `'${s}'`).join(', ')})`;
  const formFigures: [FormFigure, string][] = [
    ['received', 'true'],
    ['auditorApproved', inStages(stagesPast('AUDITOR'))],
    ['divisionApproved', inStages(stagesPast('DIVISION'))],
    ['coepApproved', inStages(stagesPast('COEP'))],
    ['finalApproved', `a.stage = 'APPROVED'`],
    ['inTraining', `a.stage = 'APPROVED' AND ${ongoing}`],
  ];
  const hiddenBatch = `EXISTS (SELECT 1 FROM ${FORMS} a WHERE a."batchId" = b.id)
        AND NOT EXISTS (SELECT 1 FROM ${FORMS} a WHERE a."batchId" = b.id AND ${SHOWN_SQL})`;
  const [[forms], [batches], courses, centres] = await Promise.all([
    run<Record<FormFigure | `open_${FormFigure}`, number>>((p) => {
      const scope = shownForms(p);
      const seen = visibleSql(access, p);
      const columns = formFigures.flatMap(([key, when]) => [
        `count(*) FILTER (WHERE ${when})::int AS "${key}"`,
        `count(*) FILTER (WHERE ${when} AND ${seen})::int AS "open_${key}"`,
      ]);
      return `SELECT ${columns.join(', ')} ${scope}`;
    }),
    run<DashboardRow['batches'] & { open_batches: number; open_ongoing: number; open_ended: number }>((p) => {
      const scope = inScope(p);
      const seen = `EXISTS (SELECT 1 FROM ${FORMS} a WHERE a."batchId" = b.id AND ${visibleSql(access, p)})`;
      return `SELECT count(*)::int AS total, count(*) FILTER (WHERE ${ongoing})::int AS ongoing,
                count(*) FILTER (WHERE ${ended})::int AS ended,
                count(*) FILTER (WHERE ${seen})::int AS open_batches,
                count(*) FILTER (WHERE ${ongoing} AND ${seen})::int AS open_ongoing,
                count(*) FILTER (WHERE ${ended} AND ${seen})::int AS open_ended
           FROM ${BATCHES} b WHERE ${scope} AND NOT (${hiddenBatch})`;
    }),
    run<DashboardRow['courses'][number]>(
      (p) => `SELECT ${COURSE} AS name, count(*)::int AS applications, count(*) FILTER (WHERE a.stage = 'APPROVED')::int AS enrolled
         ${shownForms(p)} GROUP BY 1 ORDER BY enrolled DESC, applications DESC, lower(${COURSE})`,
    ),
    run<DashboardRow['centres'][number]>(
      (p) => `SELECT b."centreCode" AS code, min(b."centreName") AS name,
                coalesce(sum(x.applications), 0)::int AS applications, coalesce(sum(x.enrolled), 0)::int AS enrolled,
                count(*)::int AS batches
           FROM ${BATCHES} b
           CROSS JOIN LATERAL (
             SELECT count(*) AS applications, count(*) FILTER (WHERE a.stage = 'APPROVED') AS enrolled
               FROM ${FORMS} a WHERE a."batchId" = b.id AND ${SHOWN_SQL}
           ) x
          WHERE ${inScope(p)} AND NOT (${hiddenBatch})
          GROUP BY b."centreCode" ORDER BY lower(min(b."centreName")), b."centreCode"`,
    ),
  ]);
  return {
    pipeline: {
      received: forms.received,
      auditorApproved: forms.auditorApproved,
      divisionApproved: forms.divisionApproved,
      coepApproved: forms.coepApproved,
      finalApproved: forms.finalApproved,
    },
    batches: { total: batches.total, ongoing: batches.ongoing, ended: batches.ended },
    inTraining: forms.inTraining,
    courses,
    centres,
    open: {
      received: forms.open_received,
      auditorApproved: forms.open_auditorApproved,
      divisionApproved: forms.open_divisionApproved,
      coepApproved: forms.open_coepApproved,
      finalApproved: forms.open_finalApproved,
      inTraining: forms.open_inTraining,
      batches: batches.open_batches,
      ongoing: batches.open_ongoing,
      ended: batches.open_ended,
    },
  };
}
