import type { PanelUser } from '../../http/auth';
import { nextStage, previousStage, type Chain, type OfficerStage } from '../../program/chain';
import { DISABILITY_ABOVE_40 } from '../../program/constants';
import { studentName } from '../../program/student-name';

/*
 * The officers' approval chain (docs/OFFICER_APPROVALS.md), with Sarthi's rules (sarthi_api ipp-access.ts) over IPP's own
 * tables. Who decides and who sees what is one place: the rights of a user and the SQL conditions every list, detail,
 * document, bulk and decision query is built with, so nothing is filtered after the fact.
 *
 * The queries read IPP's forms and batches in the shape Sarthi's had (FORMS, BATCHES): `a` = a form of a batch, `b` = its
 * batch. Stages carry Sarthi's names: AUDITOR = approval_stage NULL (sent back to the Auditor), SUPER_ADMIN = ADMIN.
 */
export const STAGES = ['AUDITOR', 'DIVISION', 'COEP', 'HEAD_OFFICE', 'SUPER_ADMIN', 'APPROVED'] as const;
export type Stage = (typeof STAGES)[number];
export const STAGE_LABELS: Readonly<Record<Stage, string>> = {
  AUDITOR: 'With TP Auditor',
  DIVISION: 'With Divisional Officer',
  COEP: 'With COEP',
  HEAD_OFFICE: 'With Head Office',
  SUPER_ADMIN: 'With Super Admin',
  APPROVED: 'Final approved',
};
/* How far along a stage is. HEAD_OFFICE and SUPER_ADMIN are the same (final) level: which of the two decides is the switch. */
export const STAGE_RANK: Readonly<Record<Stage, number>> = {
  AUDITOR: 0,
  DIVISION: 1,
  COEP: 2,
  HEAD_OFFICE: 3,
  SUPER_ADMIN: 3,
  APPROVED: 4,
};
export const FINAL_RANK = STAGE_RANK.HEAD_OFFICE;
export const PAST_LEVELS = ['AUDITOR', 'DIVISION', 'COEP'] as const;
export type PastLevel = (typeof PAST_LEVELS)[number];
export const stagesPast = (level: PastLevel): Stage[] => STAGES.filter((s) => STAGE_RANK[s] > STAGE_RANK[level]);
export const BATCH_STATUSES = ['NOT_STARTED', 'ONGOING', 'ENDED'] as const;
export type BatchStatus = (typeof BATCH_STATUSES)[number];
export const LEVELS = ['DIVISION', 'COEP', 'HEAD_OFFICE', 'SUPER_ADMIN'] as const;
export type Level = (typeof LEVELS)[number];
export const isLevel = (stage: string): stage is Level => (LEVELS as readonly string[]).includes(stage);
/* The office a decision is made for, as the history shows it. */
export const LEVEL_ROLES: Readonly<Record<Level, string>> = {
  DIVISION: 'Divisional Officer',
  COEP: 'COEP',
  HEAD_OFFICE: 'Head Officer',
  SUPER_ADMIN: 'Super Admin',
};
export const AUDITOR_ROLE = 'TP Auditor';
export const EVENTS = ['RECEIVED', 'RESUBMITTED', 'CORRECTED', 'APPROVED', 'REJECTED', 'MOVED'] as const;
export type OfficerEvent = (typeof EVENTS)[number];
export const BULK_MAX = 500;
export const OFFICER_DISTRICTS_MAX = 200;

/* IPP's stage of the database (approval_stage) and Sarthi's name of it. */
export const dbStage = (stage: Stage): string | null => (stage === 'AUDITOR' ? null : stage === 'SUPER_ADMIN' ? 'ADMIN' : stage);

/* Sarthi's name of a stage of the database, and back. */
const toLevel = (s: OfficerStage): Level => (s === 'ADMIN' ? 'SUPER_ADMIN' : s);
const fromLevel = (l: Level): OfficerStage => (l === 'SUPER_ADMIN' ? 'ADMIN' : l);

/* The next level that is on (program/chain.ts), or APPROVED. */
export function approveTo(stage: Level, chain: Chain): Stage {
  const next = nextStage(fromLevel(stage), chain);
  return next ? toLevel(next) : 'APPROVED';
}

/* The level before that is on, or the Auditor. */
export function rejectTo(stage: Level, chain: Chain): Stage {
  const back = previousStage(fromLevel(stage), chain);
  return back ? toLevel(back) : 'AUDITOR';
}

/* Whether the level decides now. */
export const levelOn = (level: Level, chain: Chain): boolean =>
  level === 'DIVISION' ? chain.division : level === 'COEP' ? chain.coep : level === 'HEAD_OFFICE' ? chain.headOffice : true;

/* ---------------------------------------------------------------------------------------------------------------- SQL */

/* Sarthi's name of a stage of approval_events / applications.approval_stage. */
export const stageName = (column: string) =>
  `(CASE ${column} WHEN 'ADMIN' THEN 'SUPER_ADMIN' WHEN 'BATCH' THEN 'AUDITOR' ELSE coalesce(${column}, 'AUDITOR') END)`;
const rankOf = (column: string) =>
  `(CASE ${column} WHEN 'DIVISION' THEN 1 WHEN 'COEP' THEN 2 WHEN 'HEAD_OFFICE' THEN 3 WHEN 'ADMIN' THEN 3 WHEN 'APPROVED' THEN 4 ELSE 0 END)`;

/*
 * The forms of the batches, as Sarthi had them. reached = the highest level the form has been at, from its stage and its
 * events that are not cleared (0 = its history was cleared and it was not sent to an officer since: nobody sees it).
 * stageEvent = the action of its latest event that is not cleared (REJECT = it was sent back).
 */
export const FORMS = `(
  SELECT p.id, p.registration_code AS "registrationId", p.registration_number AS "registrationNumber",
         ${studentName('s').full} AS "name", s.mobile, s.email,
         coalesce(oc.name_mr, oc.name_en, nullif(p.data ->> 'caste_id', '')) AS "category", ce.name AS "centre",
         coalesce(ot.name_en, nullif(p.data ->> 'technology', '')) AS "technology", p.data ->> 'gender' AS "gender",
         p.data ->> '${DISABILITY_ABOVE_40}' AS "disability",
         ${stageName('p.approval_stage')} AS "stage", p.approval_stage AS "dbStage",
         coalesce(p.stage_updated_at, p.updated_at) AS "stageUpdatedAt", p.batch_id AS "batchId",
         GREATEST(${rankOf('p.approval_stage')}, coalesce(ev.rank, 0)) AS "reached", ev.last AS "stageEvent"
    FROM applications p
    JOIN student_accounts s ON s.id = p.account_id AND s.deleted_at IS NULL
    LEFT JOIN program_options oc ON oc.id = p.caste_id
    LEFT JOIN program_options ot ON ot.kind = 'TECHNOLOGY' AND ot.code = p.data ->> 'technology' AND ot.deleted_at IS NULL
    LEFT JOIN centres ce ON ce.id = p.centre_id
    LEFT JOIN LATERAL (
      SELECT max(GREATEST(${rankOf('e.from_stage')}, ${rankOf('e.to_stage')})) AS rank,
             (array_agg(e.action ORDER BY e.seq DESC))[1] AS last
        FROM approval_events e WHERE e.application_id = p.id AND e.cleared_at IS NULL
    ) ev ON true
   WHERE p.batch_id IS NOT NULL AND p.deleted_at IS NULL AND p.status = 'SUBMITTED'
)`;

/* The batches, as Sarthi had them (status: the Auditor starts and ends a batch). */
export const BATCHES = `(
  SELECT b.id, b.code, b.name, b.size, b.district_id AS "districtId", c.code AS "centreCode", c.name AS "centreName",
         b.start_date AS "startDate", b.end_date AS "endDate", b.delivery_mode AS "deliveryMode", t.name_en AS "technologyName",
         u.name AS "sentBy", b.created_at AS "receivedAt",
         CASE WHEN b.ended_at IS NOT NULL THEN 'ENDED' WHEN b.started_at IS NOT NULL THEN 'ONGOING' ELSE 'NOT_STARTED' END AS "status",
         b.started_at AS "startedAt", b.ended_at AS "endedAt", b.updated_at AS "updatedAt"
    FROM batches b
    JOIN centres c ON c.id = b.centre_id
    LEFT JOIN program_options t ON t.id = b.technology_id
    LEFT JOIN panel_users u ON u.id = b.created_by
   WHERE b.deleted_at IS NULL
)`;

/* ------------------------------------------------------------------------------------------------------------- access */

export interface OfficerAccess {
  userId: string;
  /* The levels the user's rights cover, whether or not the Head Office switch lets them decide now. */
  levels: readonly Level[];
  /* The stages the user decides now. */
  decides: readonly Level[];
  /* Reads everything: the Super Admin, and a user whose only right here is officer.view. */
  seesAll: boolean;
}

/* Whether the user may open the officers' screens at all. */
export const isOfficer = (user: PanelUser): boolean =>
  user.isSuper ||
  ['officer.view', 'officer.division', 'officer.coep', 'officer.head_office'].some((p) =>
    user.permissions.has(p as never),
  );

export function accessOf(user: PanelUser, chain: Chain): OfficerAccess {
  /*
   * The Super Admin holds every permission but decides at no level: they see every form and decide none (panel/common.ts
   * notBySuper).
   */
  const levels: Level[] = user.isSuper
    ? []
    : (
        [
          ['officer.division', 'DIVISION'],
          ['officer.coep', 'COEP'],
          ['officer.head_office', 'HEAD_OFFICE'],
        ] as const
      )
        .filter(([p]) => user.permissions.has(p))
        .map(([, level]) => level);
  const decides = levels.filter((l) => levelOn(l, chain));
  return { userId: user.id, levels, decides, seesAll: user.isSuper || !levels.length };
}

/* Positional parameters of a hand-written query. */
export class SqlParams {
  readonly values: unknown[] = [];
  add(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }
}

export const SHOWN_SQL = `a."reached" > 0`;

function scopeSql(access: OfficerAccess, level: Level, p: SqlParams): string {
  switch (level) {
    case 'DIVISION':
      return `(${SHOWN_SQL} AND EXISTS (SELECT 1 FROM panel_user_districts ud WHERE ud.user_id = ${p.add(access.userId)}::uuid AND ud.district_id = b."districtId"))`;
    case 'COEP':
      return `a."reached" >= ${STAGE_RANK.COEP}`;
    case 'HEAD_OFFICE':
      return `a."reached" >= ${FINAL_RANK}`;
    case 'SUPER_ADMIN':
      return SHOWN_SQL;
  }
}

const any = (conditions: string[]): string => (conditions.length ? `(${conditions.join(' OR ')})` : 'false');
const inStages = (stages: readonly Stage[]): string =>
  stages.length ? `a."stage" IN (${stages.map((s) => `'${s}'`).join(', ')})` : 'false';

export function visibleSql(access: OfficerAccess, p: SqlParams): string {
  if (access.seesAll) return SHOWN_SQL;
  return any(access.levels.map((l) => scopeSql(access, l, p)));
}

export function canDecideSql(access: OfficerAccess, p: SqlParams): string {
  return any(access.decides.map((l) => `(a."stage" = '${l}' AND ${scopeSql(access, l, p)})`));
}

function beyondSql(access: OfficerAccess, p: SqlParams, beyond: (stage: number, level: number) => boolean): string {
  if (!access.levels.length) return 'false';
  const conditions = access.levels.map((l) => {
    const stages = STAGES.filter((s) => beyond(STAGE_RANK[s], STAGE_RANK[l]));
    return `(NOT ${scopeSql(access, l, p)} OR ${inStages(stages)})`;
  });
  return `(${conditions.join(' AND ')})`;
}
export const aboveSql = (access: OfficerAccess, p: SqlParams): string => beyondSql(access, p, (stage, level) => stage > level);
export const belowSql = (access: OfficerAccess, p: SqlParams): string => beyondSql(access, p, (stage, level) => stage < level);

/* Districts limit what the user sees only when Divisional Officer is their only level. */
export const limitedToDistricts = (access: OfficerAccess): boolean =>
  access.levels.length === 1 && access.levels[0] === 'DIVISION';
