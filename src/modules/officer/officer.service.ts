import type { Request, Response } from 'express';
import { one, pool, rows, transaction, type Db } from '../../db/pool';
import type { PanelUser } from '../../http/auth';
import { AppError } from '../../http/errors';
import { pageMeta } from '../../lib/paging';
import {
  anyLevelOn,
  CHAIN_KEY,
  CHAIN_LOCK_KEY,
  holdChain,
  levelsOn,
  notifyFinalApproved,
  previousStage,
  readChain,
  type Chain,
} from '../../program/chain';
import { formOfBatch, sendDocument } from './officer.form';
import { audit } from '../../services/audit';
import {
  accessOf,
  approveTo,
  dbStage,
  isLevel,
  LEVEL_ROLES,
  limitedToDistricts,
  rejectTo,
  STAGE_LABELS,
  type Level,
  type OfficerAccess,
  type Stage,
} from './officer.access';
import {
  dashboardFigures,
  officerRepository as repository,
  type ApplicationListRow,
  type BatchListRow,
  type EventRow,
} from './officer.repository';
import type { DashboardQuery, ListApplicationsQuery, ListBatchesQuery } from './officer.schemas';

/*
 * The officers' approval chain in IPP (docs/OFFICER_APPROVALS.md), as Sarthi ran it (ipp-approvals.service.ts). A decision
 * locks the forms, checks the officer's rights on the stage they are at now, and stores the new stage and the history in one
 * transaction.
 */
type Decision = { event: 'APPROVED'; reason: string | null } | { event: 'REJECTED'; reason: string };

export interface DecidedMany {
  approved: number;
  skipped: number;
  applications: { id: string; stage: Stage; stageLabel: string }[];
}

const notFound = (what: string) => AppError.notFound(`${what} not found`);
const notYours = () => AppError.conflict('This form is not yours to decide now', 'NOT_YOURS_TO_DECIDE');
const actor = (user: PanelUser) => ({ kind: 'PANEL' as const, id: user.id });

function assertReasons(found: { decidedHere: boolean }[], decision: Decision, many: boolean): void {
  if (decision.event !== 'APPROVED' || decision.reason) return;
  const again = found.filter((r) => r.decidedHere).length;
  if (!again) return;
  throw AppError.validation([
    {
      field: 'body.reason',
      message: many
        ? `Approval reason is required: ${again} of these applications were rejected before, so this is their second approval.`
        : 'Approval reason is required: the application was rejected before, so this is its second approval.',
    },
  ]);
}

/* ------------------------------------------------------------------------------------------------------------- shapes */

const iso = (v: Date | string): string => new Date(v).toISOString();
const isoOrNull = (v: Date | string | null): string | null => (v === null ? null : iso(v));
const target = (stage: Stage) => ({ stage, label: STAGE_LABELS[stage] });
const eventDto = (e: EventRow) => ({ ...e, at: iso(e.at) });

const rowDto = (r: ApplicationListRow) => ({
  id: r.id,
  registrationId: r.registrationId,
  registrationNumber: r.registrationNumber,
  name: r.name,
  mobile: r.mobile,
  email: r.email,
  district: { id: r.districtId, name: r.districtName },
  category: r.category,
  centre: r.centre,
  technology: r.technology,
  stage: r.stage,
  stageLabel: STAGE_LABELS[r.stage],
  stageUpdatedAt: iso(r.stageUpdatedAt),
  batch: { id: r.batchId, code: r.batchCode, name: r.batchName, centre: { code: r.batchCentreCode, name: r.batchCentreName } },
  documents: { uploaded: r.uploaded, verified: r.verified },
  lastEvent: r.lastEvent ? eventDto(r.lastEvent) : null,
  canDecide: r.canDecide,
  reasonRequired: r.canDecide && r.decidedHere,
});

const batchDto = (b: BatchListRow) => ({
  id: b.id,
  code: b.code,
  name: b.name,
  district: { id: b.districtId, name: b.districtName },
  centre: { code: b.centreCode, name: b.centreName },
  size: b.size,
  startDate: b.startDate,
  endDate: b.endDate,
  deliveryMode: b.deliveryMode,
  technology: b.technologyName,
  sentBy: b.sentBy,
  receivedAt: iso(b.receivedAt),
  status: b.status,
  startedAt: isoOrNull(b.startedAt),
  endedAt: isoOrNull(b.endedAt),
  students: b.students,
  stages: b.stages,
  toDecide: b.toDecide,
});

const chainDto = (c: Chain) => ({ division: c.division, coep: c.coep, headOffice: c.headOffice });

/* ------------------------------------------------------------------------------------------------------------ reading */

async function accessNow(user: PanelUser): Promise<{ access: OfficerAccess; chain: Chain }> {
  const chain = await readChain();
  return { access: accessOf(user, chain), chain };
}

export async function summary(user: PanelUser) {
  const { access, chain } = await accessNow(user);
  const { stages, toDecide, sentBack, views } = await repository.counts(access);
  return {
    stages: access.decides,
    districts: limitedToDistricts(access) ? await repository.districtsOf(user.id) : null,
    headOfficeEnabled: chain.headOffice,
    chain: chainDto(chain),
    toDecide,
    sentBack,
    counts: stages,
    views,
  };
}

export async function dashboard(user: PanelUser, q: DashboardQuery) {
  const { access } = await accessNow(user);
  const districts = limitedToDistricts(access) ? await repository.districtsOf(user.id) : null;
  const scope = { districtIds: districts ? districts.map((d) => d.id) : null, centreCode: q.centreCode ?? null };
  return { districts, ...(await dashboardFigures(access, scope)) };
}

export async function listApplications(user: PanelUser, q: ListApplicationsQuery) {
  const { access } = await accessNow(user);
  const { items, total } = await repository.listApplications(access, q);
  return { items: items.map(rowDto), meta: pageMeta(q, total) };
}

export async function application(user: PanelUser, id: string) {
  const { access, chain } = await accessNow(user);
  const row = await repository.findApplication(access, id);
  if (!row) throw notFound('Application');
  const [form, history] = await Promise.all([formOfBatch(pool, id), repository.history(id)]);
  if (!form) throw notFound('Application');
  const level: Level | null = row.canDecide && isLevel(row.stage) ? row.stage : null;
  return {
    ...rowDto(row),
    aadhaarMasked: form.aadhaar_masked,
    formDistrict: form.district,
    submittedAt: iso(form.submitted_at),
    auditor: {
      approvedAt: isoOrNull(form.auditor_approved_at),
      by: form.auditor_approved_by,
      reason: form.auditor_approval_reason,
    },
    fields: form.fields.map((f) => ({ key: f.key, step: f.step, labelEn: f.label_en, labelMr: f.label_mr, type: f.type, text: f.text })),
    documentList: form.documents.map((d) => ({
      code: d.code,
      name: d.name,
      nameMr: d.name_mr,
      required: d.required,
      kind: d.kind,
      file: d.file ? { name: d.file.name, mime: d.file.mime, size: d.file.size, uploadedAt: iso(d.file.uploaded_at) } : null,
      verified: d.verified,
      verifiedAt: isoOrNull(d.verified_at),
      verifiedBy: d.verified_by,
    })),
    edits: form.edits.map((e) => ({ at: iso(e.at), by: e.by, changes: e.changes })),
    history: history.map(eventDto),
    approveTo: level ? target(approveTo(level, chain)) : null,
    rejectTo: level ? target(rejectTo(level, chain)) : null,
  };
}

/* A document of a form the user sees. */
export async function document(user: PanelUser, res: Response, id: string, code: string): Promise<void> {
  const { access } = await accessNow(user);
  if (!(await repository.isVisible(access, id))) throw notFound('Application');
  await sendDocument(res, id, code);
}

export async function listBatches(user: PanelUser, q: ListBatchesQuery) {
  const { access } = await accessNow(user);
  const { items, total } = await repository.listBatches(access, q);
  return { items: items.map(batchDto), meta: pageMeta(q, total) };
}

export async function batch(user: PanelUser, id: string) {
  const { access } = await accessNow(user);
  const row = await repository.findBatch(access, id);
  if (!row) throw notFound('Batch');
  return batchDto(row);
}

export const districts = () => repository.activeDistricts();
export const centres = () => repository.centres();

/* ----------------------------------------------------------------------------------------------------------- deciding */

/* The new stage and the history of the locked forms. */
async function store(
  db: Db,
  user: PanelUser,
  found: { id: string; stage: Level }[],
  decision: Decision,
  chain: Chain,
): Promise<DecidedMany['applications']> {
  if (!found.length) return [];
  const approve = decision.event === 'APPROVED';
  const moves = found.map((r) => ({ id: r.id, from: r.stage, to: approve ? approveTo(r.stage, chain) : rejectTo(r.stage, chain) }));
  for (const m of moves) {
    if (m.to === 'AUDITOR')
      /* Back with the Auditor: the batch and the checks of the documents stay (as a rejection from Sarthi did). */
      await db.query(
        `UPDATE applications SET approval_stage = NULL, approved_at = NULL, approved_by = NULL, stage_updated_at = now() WHERE id = $1`,
        [m.id],
      );
    else await db.query(`UPDATE applications SET approval_stage = $2, stage_updated_at = now() WHERE id = $1`, [m.id, dbStage(m.to)]);
    await db.query(
      `INSERT INTO approval_events (application_id, action, from_stage, to_stage, reason, actor_kind, panel_user_id, actor_name, actor_role)
       VALUES ($1, $2, $3, $4, $5, 'PANEL', $6, $7, $8)`,
      [m.id, approve ? 'APPROVE' : 'REJECT', dbStage(m.from), dbStage(m.to) ?? 'AUDITOR', decision.reason, user.id, user.name, LEVEL_ROLES[m.from]],
    );
  }
  const final = moves.filter((m) => m.to === 'APPROVED');
  if (final.length) await notifyFinalApproved(db, final.map((m) => m.id), LEVEL_ROLES[final[0].from]);
  return moves.map((m) => ({ id: m.id, stage: m.to, stageLabel: STAGE_LABELS[m.to] }));
}

async function decideOne(req: Request, user: PanelUser, id: string, decision: Decision) {
  await transaction(async (db) => {
    const chain = await holdChain(db);
    const access = accessOf(user, chain);
    const found = await repository.lockDecidable(db, access, { ids: [id] });
    if (!found.length) throw (await repository.isVisible(access, id, db)) ? notYours() : notFound('Application');
    assertReasons(found, decision, false);
    const [done] = await store(db, user, found, decision, chain);
    await audit.inTx(db, req, {
      action: decision.event === 'APPROVED' ? 'officer.application.approve' : 'officer.application.reject',
      resource: 'application',
      resourceId: id,
      actor: actor(user),
      details: { from: found[0].stage, to: done.stage },
    });
  });
  return application(user, id);
}

export const approve = (req: Request, user: PanelUser, id: string, reason: string | null) =>
  decideOne(req, user, id, { event: 'APPROVED', reason });
export const reject = (req: Request, user: PanelUser, id: string, reason: string) =>
  decideOne(req, user, id, { event: 'REJECTED', reason });

export async function approveMany(req: Request, user: PanelUser, ids: string[], reason: string | null): Promise<DecidedMany> {
  return transaction(async (db) => {
    const chain = await holdChain(db);
    const found = await repository.lockDecidable(db, accessOf(user, chain), { ids });
    assertReasons(found, { event: 'APPROVED', reason }, true);
    const done = await store(db, user, found, { event: 'APPROVED', reason }, chain);
    const skipped = ids.length - done.length;
    if (done.length)
      await audit.inTx(db, req, {
        action: 'officer.application.approve_many',
        resource: 'application',
        resourceId: null,
        actor: actor(user),
        details: { approved: done.length, skipped, applicationIds: done.map((d) => d.id) },
      });
    return { approved: done.length, skipped, applications: done };
  });
}

export async function approveBatch(req: Request, user: PanelUser, batchId: string, reason: string | null): Promise<DecidedMany> {
  return transaction(async (db) => {
    const chain = await holdChain(db);
    const access = accessOf(user, chain);
    if (!(await repository.isBatchVisible(access, batchId, db))) throw notFound('Batch');
    const found = await repository.lockDecidable(db, access, { batchId });
    assertReasons(found, { event: 'APPROVED', reason }, true);
    const done = await store(db, user, found, { event: 'APPROVED', reason }, chain);
    if (done.length)
      await audit.inTx(db, req, {
        action: 'officer.batch.approve',
        resource: 'batch',
        resourceId: batchId,
        actor: actor(user),
        details: { approved: done.length, applicationIds: done.map((d) => d.id) },
      });
    return { approved: done.length, skipped: 0, applications: done };
  });
}

/* ---------------------------------------------------------------------------------------------------- approval chain */

export async function chainState() {
  const chain = await readChain();
  const row = await one<{ updated_at: Date; name: string | null }>(
    `SELECT s.updated_at, u.name FROM settings s LEFT JOIN panel_users u ON u.id = s.updated_by WHERE s.key = $1`,
    [CHAIN_KEY],
  );
  return { ...chainDto(chain), updatedAt: row ? iso(row.updated_at) : null, updatedBy: row?.name ?? null };
}

export const CHAIN_EMPTY = 'At least one officer level must stay on: the last level that is on gives the final approval.';

/*
 * Switches officers' levels on or off (Super Admin); at least one stays on. The forms waiting at a level that is switched off
 * move on to the next level that is on, in the same transaction (MOVE in the history), so no form waits at a level nobody
 * decides. Where none is after it, the ones an officer's approval brought there are final approved at once (the last level
 * before it that is on approved them) and the centre is told; the others (moved there past a level that was off, or sent back
 * to it) go to that level to decide, so no form is final approved without an officer's approval. Head Office on again takes back the forms left with the Super Admin. A level switched on again takes no form
 * back: the forms already past it stay where they are.
 */
export async function setChain(req: Request, user: PanelUser, change: Partial<Chain>) {
  const moved = await transaction(async (db) => {
    await db.query(`SELECT pg_advisory_xact_lock($1)`, [CHAIN_LOCK_KEY]);
    const before = await readChain(db);
    const after: Chain = { ...before, ...change };
    if (!anyLevelOn(after)) throw AppError.conflict(CHAIN_EMPTY, 'CHAIN_EMPTY');
    if (after.division === before.division && after.coep === before.coep && after.headOffice === before.headOffice) return 0;
    await db.query(
      `INSERT INTO settings (key, value, updated_at, updated_by) VALUES ($1, $2, now(), $3)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`,
      [CHAIN_KEY, JSON.stringify({ division: after.division, coep: after.coep, head_office: after.headOffice }), user.id],
    );
    /* Each officer stage that is not on any more goes to where an approval from it would go now. */
    const on = new Set<string>(levelsOn(after));
    let n = 0;
    for (const from of ['DIVISION', 'COEP', 'HEAD_OFFICE', 'ADMIN'] as const) {
      if (on.has(from)) continue;
      /* Forms left with the Super Admin: to the Head Office once it is on again; else still the Super Admin's to decide. */
      if (from === 'ADMIN' && !after.headOffice) continue;
      const to = from === 'ADMIN' ? 'HEAD_OFFICE' : dbStage(approveTo(from, after));
      /* approved = an officer's approval brought it to this stage (its latest step). */
      const waiting = await rows<{ id: string; approved: boolean }>(
        `SELECT p.id, coalesce((SELECT e.action = 'APPROVE' AND e.from_stage IN ('DIVISION', 'COEP', 'HEAD_OFFICE', 'ADMIN')
                                FROM approval_events e WHERE e.application_id = p.id ORDER BY e.seq DESC LIMIT 1), false) AS approved
           FROM applications p WHERE p.approval_stage = $1 AND p.batch_id IS NOT NULL AND p.deleted_at IS NULL ORDER BY p.id FOR UPDATE OF p`,
        [from],
        db,
      );
      if (!waiting.length) continue;
      const by = from === 'ADMIN' ? null : previousStage(from, after);
      const groups =
        to === 'APPROVED' && by
          ? [
              { to: 'APPROVED', ids: waiting.filter((w) => w.approved).map((w) => w.id) },
              { to: by, ids: waiting.filter((w) => !w.approved).map((w) => w.id) },
            ]
          : [{ to, ids: waiting.map((w) => w.id) }];
      for (const g of groups) {
        if (!g.ids.length) continue;
        await db.query(`UPDATE applications SET approval_stage = $2, stage_updated_at = now() WHERE id = ANY($1::uuid[])`, [g.ids, g.to]);
        await db.query(
          `INSERT INTO approval_events (application_id, action, from_stage, to_stage, actor_kind, panel_user_id, actor_name, actor_role)
           SELECT t.id, 'MOVE', $2, $3, 'PANEL', $4, $5, 'Super Admin' FROM unnest($1::uuid[]) WITH ORDINALITY AS t (id, n) ORDER BY t.n`,
          [g.ids, from, g.to, user.id, user.name],
        );
        /* Final approved: by the last level before it that is on, which approved them. */
        if (g.to === 'APPROVED')
          await notifyFinalApproved(db, g.ids, by === 'DIVISION' ? 'Divisional Officer' : by === 'COEP' ? 'COEP' : 'Super Admin');
        n += g.ids.length;
      }
    }
    await audit.inTx(db, req, {
      action: 'officer.chain',
      resource: 'setting',
      resourceId: CHAIN_KEY,
      actor: actor(user),
      details: { from: chainDto(before), to: chainDto(after), moved: n },
    });
    return n;
  });
  return { ...(await chainState()), moved };
}

export async function headOfficeState() {
  const s = await chainState();
  return { enabled: s.headOffice, updatedAt: s.updatedAt, updatedBy: s.updatedBy };
}

export async function setHeadOffice(req: Request, user: PanelUser, enabled: boolean) {
  const s = await setChain(req, user, { headOffice: enabled });
  return { enabled: s.headOffice, updatedAt: s.updatedAt, updatedBy: s.updatedBy, moved: s.moved };
}

/* ----------------------------------------------------------------------------------------------- Divisional Officers */

/*
 * A Divisional Officer: a user who holds officer.division, by their role (and not denied it personally) or by a personal
 * grant. The Super Admin is not one: they decide only at the Super Admin's level.
 */
const IS_OFFICER = `u.deleted_at IS NULL
  AND EXISTS (SELECT 1 FROM roles r WHERE r.id = u.role_id AND r.deleted_at IS NULL AND NOT r.is_super)
  AND (EXISTS (SELECT 1 FROM user_permissions o WHERE o.user_id = u.id AND o.permission = 'officer.division' AND o.allowed)
    OR (EXISTS (SELECT 1 FROM role_permissions rp WHERE rp.role_id = u.role_id AND rp.permission = 'officer.division')
        AND NOT EXISTS (SELECT 1 FROM user_permissions o WHERE o.user_id = u.id AND o.permission = 'officer.division' AND NOT o.allowed)))`;

interface OfficerDto {
  id: string;
  name: string;
  email: string;
  isActive: boolean;
  districts: { id: string; name: string }[];
}

const officersOf = (db: Db, userId?: string) =>
  rows<OfficerDto>(
    `SELECT u.id, u.name, u.email, u.is_active AS "isActive",
            coalesce((SELECT jsonb_agg(jsonb_build_object('id', d.id, 'name', d.name) ORDER BY lower(d.name), d.id)
                        FROM panel_user_districts ud JOIN districts d ON d.id = ud.district_id WHERE ud.user_id = u.id), '[]'::jsonb) AS districts
       FROM panel_users u WHERE ${IS_OFFICER} ${userId ? 'AND u.id = $1' : ''}
      ORDER BY u.is_active DESC, lower(u.name), u.id`,
    userId ? [userId] : [],
    db,
  );

export async function officers() {
  const [list, withoutOfficer] = await Promise.all([
    officersOf(pool),
    rows<{ id: string; name: string; waiting: number }>(
      `SELECT d.id, d.name, count(*)::int AS waiting
         FROM applications p JOIN batches b ON b.id = p.batch_id JOIN districts d ON d.id = b.district_id
        WHERE p.approval_stage = 'DIVISION' AND p.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM panel_user_districts ud JOIN panel_users u ON u.id = ud.user_id
                           WHERE ud.district_id = d.id AND u.is_active AND ${IS_OFFICER})
        GROUP BY d.id, d.name ORDER BY lower(d.name), d.id`,
    ),
  ]);
  return { officers: list, withoutOfficer };
}

/* Replaces the officer's districts. */
export async function setOfficerDistricts(req: Request, user: PanelUser, userId: string, districtIds: string[]) {
  return transaction(async (db) => {
    const found = await rows(`SELECT 1 FROM panel_users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [userId], db);
    if (!found.length) throw AppError.notFound('User not found');
    const [officer] = await officersOf(db, userId);
    if (!officer) throw AppError.conflict('This user is not a Divisional Officer', 'NOT_A_DIVISIONAL_OFFICER');
    const changed = await replaceDistricts(db, userId, districtIds, officer.districts.map((d) => d.id));
    if (changed.added.length || changed.removed.length)
      await audit.inTx(db, req, {
        action: 'officer.districts',
        resource: 'panel_user',
        resourceId: userId,
        actor: actor(user),
        details: changed,
      });
    const [after] = await officersOf(db, userId);
    return after;
  });
}

/*
 * Sets a user's districts (inside the caller's transaction): a district they have already stays, even when it was switched off
 * since; a new one must be active (else 422).
 */
export async function replaceDistricts(
  db: Db,
  userId: string,
  districtIds: string[],
  before?: string[],
): Promise<{ added: string[]; removed: string[] }> {
  const had = new Set(
    before ?? (await rows<{ district_id: string }>(`SELECT district_id FROM panel_user_districts WHERE user_id = $1`, [userId], db)).map((r) => r.district_id),
  );
  const wanted = new Set(districtIds);
  const removed = [...had].filter((id) => !wanted.has(id));
  const added = districtIds.filter((id) => !had.has(id));
  if (added.length) {
    const usable = await rows<{ id: string }>(
      `SELECT id FROM districts WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL AND is_active`,
      [added],
      db,
    );
    const known = new Set(usable.map((d) => d.id));
    const unknown = added.filter((id) => !known.has(id));
    if (unknown.length)
      throw AppError.validation(
        unknown.map((id) => ({ field: 'body.districtIds', message: `${id} is not an active district` })),
        'Unknown or inactive district',
      );
  }
  if (removed.length)
    await db.query(`DELETE FROM panel_user_districts WHERE user_id = $1 AND district_id = ANY($2::uuid[])`, [userId, removed]);
  if (added.length)
    await db.query(
      `INSERT INTO panel_user_districts (user_id, district_id) SELECT $1, unnest($2::uuid[]) ON CONFLICT DO NOTHING`,
      [userId, added],
    );
  return { added, removed };
}
