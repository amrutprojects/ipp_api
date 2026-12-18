import { entryStage, holdChain, readChain } from '../../program/chain';
import type { Request } from 'express';
import { DatabaseError } from 'pg';
import { one, pool, rows, transaction, type Db } from '../../db/pool';
import type { PanelUser } from '../../http/auth';
import { AppError, ERROR_CODES, type RefusedStudent } from '../../http/errors';
import { today } from '../../lib/dates';
import { pageMeta } from '../../lib/paging';
import { approvalDto, batchApproval, batchProgress, recordMove, type BatchProgress } from '../../program/approval';
import { allVerified, unverifiedDocuments } from '../../program/document-checks';
import { filterDto } from '../../program/filters';
import { loadProgram, type Program } from '../../program/masters';
import { batchSizeOf } from '../../program/settings';
import { inCentres } from '../../program/scope';
import { audit } from '../../services/audit';
import {
  findBatch,
  findBatches,
  findMembers,
  lockBatch,
  lockCandidates,
  type BatchRow,
  type CandidateRow,
} from './batches.repository';
import type { FinalShownAs } from '../../program/final-view';
import type { BatchExecution, BatchListQuery, BatchRunBody, BatchStartBody, CreateBatchBody, UpdateBatchBody } from './batches.schemas';
import { actor, notBySuper, people } from './common';
import { confirmIdentity } from './users.service';

/*
 * Batches: a named group of exactly as many students as the batch size of its centre (Settings → Batch size, per centre),
 * all of one district, at a center of the Center Master. While the form does not require a district, students without one go with any; a batch of only such
 * students is of its center's district. The Auditor makes one of approved forms that wait for a batch, which sends them to
 * the first officer level that is on at once. Its name, center, dates, delivery mode and technology can be changed until an
 * officer approves one of its students (DETAILS_LOCKED).
 *
 * Capacity: the size is taken from Settings when the batch is made and saved with it (batches.size); a later change of the
 * setting, up or down, is for new batches only. A batch is made complete: never with fewer students than its size (nor more).
 * A student sent back to the Auditor may be moved to another batch with a free place (batch-transfer.service), or taken out
 * of the batch by the Centre Auditor (batch-removals.service); the batch left then has a free place. Batches made with fewer
 * before this rule keep their free places. Add Candidates may fill free places with approved students waiting for a batch;
 * it is never required.
 *
 * Start: the batch size does not count. A batch starts once it has a student and every student in it now is final approved
 * (30 made, 2 rejected and removed: the 28 start). A student sent back to the Auditor who is still in the batch holds it
 * until the Auditor sends them on again (and they are approved) or removes them.
 */

const NAME_TAKEN = 'A batch with this name already exists. Choose another name.';
const nameTaken = () => new AppError(409, NAME_TAKEN, ERROR_CODES.CONFLICT, [{ field: 'body.name', message: NAME_TAKEN }]);
const invalid = (field: string, message: string) => AppError.validation([{ field: `body.${field}`, message }]);

/* Two batches given one name at the same moment: the second is refused by the index. */
async function orNameTaken<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    throw err instanceof DatabaseError && err.constraint === 'uq_batches_name' ? nameTaken() : err;
  }
}

/* ---------------------------------------------------------------------------------------------------------------- views */

/*
 * Where the batch is: NOT_STARTED, ONGOING (started, not ended) or ENDED, when and by whom; ready = every student of it is
 * finally approved, so it may start.
 */
export type RunStatus = 'NOT_STARTED' | 'ONGOING' | 'ENDED';
export const runStatus = (b: { started_at: Date | null; ended_at: Date | null }): RunStatus =>
  b.ended_at ? 'ENDED' : b.started_at ? 'ONGOING' : 'NOT_STARTED';
const allApproved = (p: BatchProgress) => p.students > 0 && p.stages.APPROVED === p.students;

/* How full the batch is, by its own saved size (never by today's Settings). */
export const capacityOf = (size: number, students: number) => ({
  size,
  students,
  remaining: Math.max(size - students, 0),
  complete: students >= size,
});
export const NO_STUDENTS = 'This batch has no students: add candidates before it can start.';
/* Why the batch cannot start now; null = it can (or it already did). Its size does not count, only the students in it now. */
function notReady(b: BatchRow, p: BatchProgress): string | null {
  if (b.started_at) return null;
  if (!p.students) return NO_STUDENTS;
  if (allApproved(p)) return null;
  const back = p.stages.AUDITOR;
  return (
    `A batch starts once every student of it is final approved: ${p.stages.APPROVED} of ${p.students} are now.` +
    (back
      ? /* Read by everyone who opens the batch, the Super Admin and officers too: it says what the Auditor does. */
        ` ${people(back)} ${back === 1 ? 'is' : 'are'} back with the Auditor, who sends them to the officers again or removes them from the batch.`
      : '')
  );
}
/* A day as the screens show it: 2027-03-14 → 14/03/2027. */
const dayText = (day: string) => day.split('-').reverse().join('/');
/* The day after a day (YYYY-MM-DD). */
const dayAfter = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/*
 * The first day an ongoing batch may be ended, and the earliest end date it may be given: its end date, set at the start (a
 * batch is not ended early). A batch started without one (before the start asked for it) may end the day after its start
 * date, or from the day it was started. null = not ongoing.
 */
export function endsFrom(b: Pick<BatchRow, 'started_at' | 'ended_at' | 'start_date' | 'end_date'>): string | null {
  if (!b.started_at || b.ended_at) return null;
  return b.end_date ?? (b.start_date ? dayAfter(b.start_date) : today(b.started_at));
}

/*
 * The batch's execution status, from whether it was started and ended and its dates, where the program is run (today): the
 * list filters by the same rule (batches.repository.ts executionSql). A started batch is SCHEDULED before its start date and
 * END_DUE from its end date (endsFrom: the first day it may be ended) until the Auditor ends it.
 */
export function executionStatus(
  b: Pick<BatchRow, 'started_at' | 'ended_at' | 'start_date' | 'end_date'>,
  ready: boolean,
  day: string = today(),
): BatchExecution {
  if (b.ended_at) return 'ENDED';
  if (!b.started_at) return ready ? 'READY' : 'NOT_STARTED';
  if (b.start_date && day < b.start_date) return 'SCHEDULED';
  return day >= endsFrom(b)! ? 'END_DUE' : 'ONGOING';
}

const runDto = (b: BatchRow, p: BatchProgress) => ({
  status: runStatus(b),
  /* Its execution status (executionStatus), as the Batches list and the batch page show it. */
  execution: executionStatus(b, allApproved(p)),
  /* Every student in it now final approved (at least one); its size does not count. */
  ready: allApproved(p),
  ready_reason: notReady(b, p),
  started_at: b.started_at,
  started_by: b.started_by,
  ended_at: b.ended_at,
  ended_by: b.ended_by,
  /* An ongoing batch: the first day it may be ended (its end date); null otherwise. */
  ends_from: endsFrom(b),
});

/* Batches as listed, each with where its students are now. */
async function batchDtos(list: BatchRow[], db: Db) {
  const ids = list.map((b) => b.id);
  const [progress, approval] = await Promise.all([batchProgress(ids, db), batchApproval(ids, db)]);
  return list.map((b) => ({
    id: b.id,
    code: b.code,
    name: b.name,
    centre: { id: b.centre_id, name: b.centre_name, code: b.centre_code },
    district: { id: b.district_id, name: b.district_name },
    size: b.size,
    ...progress.get(b.id)!,
    capacity: capacityOf(b.size, progress.get(b.id)!.students),
    run: runDto(b, progress.get(b.id)!),
    /* Batch Approval Status (program/approval.ts batchApproval): a line for each level that has approved its students. */
    approval_status: approval.get(b.id) ?? null,
    /* How many of its students chose another center than the batch's. */
    other_centre: b.other_centre,
    start_date: b.start_date,
    end_date: b.end_date,
    delivery_mode: b.delivery_mode,
    technology:
      b.technology_id && b.technology_code ? { id: b.technology_id, code: b.technology_code, name: b.technology_name } : null,
    created_at: b.created_at,
    created_by: b.created_by,
    updated_at: b.updated_at,
    updated_by: b.updated_by,
  }));
}

/* Every batch, newest first; search by its code or name, its center or its district. */
export async function listBatches(q: BatchListQuery, user: PanelUser, as: FinalShownAs = 'APPROVED') {
  const { items, total } = await findBatches(q, user.centres, as);
  return { items: await batchDtos(items, pool), meta: pageMeta(q, total) };
}

/* One batch with its students: where each one is in the approval, and why one was sent back. */
export async function batch(id: string, db: Db = pool) {
  const b = await findBatch(id, db);
  if (!b) throw AppError.notFound('Batch not found');
  const [dto] = await batchDtos([b], db);
  const members = await findMembers(id, db);
  const program = await loadProgram(db);
  /* Every start and end, oldest first. */
  /* Every start and end with the batch's dates as they were set then (null on the ones made before migration 0028). */
  const runs = await rows<{
    action: 'START' | 'END';
    at: Date;
    by: string;
    recorded_at: Date;
    start_date: string | null;
    end_date: string | null;
  }>(
    `SELECT action, at, actor_name AS by, created_at AS recorded_at, start_date, end_date
     FROM batch_runs WHERE batch_id = $1 ORDER BY seq`,
    [id],
    db,
  );
  return {
    ...dto!,
    runs,
    /* The name, centre, dates, delivery mode and technology can no longer be changed (an officer has approved). */
    details_locked: await detailsLocked(db, id),
    members: members.map((m) => {
      const approval = approvalDto(m);
      return {
        id: m.id,
        name: m.full_name,
        email: m.email,
        mobile_number: m.mobile,
        registration_id: m.registration_code,
        register_id: approval.register_id,
        ...filterDto(m),
        centre_id: m.centre_id,
        technology: m.technology ? (program.optionName('TECHNOLOGY', m.technology) ?? m.technology) : null,
        approval,
      };
    }),
  };
}

/* --------------------------------------------------------------------------------------------------------------- checks */

/* A center a batch may be placed at (its district); kept from being switched off or deleted until the batch is saved. */
async function checkCentre(db: Db, id: string): Promise<{ id: string; district_id: string }> {
  const centre = await one<{ id: string; is_active: boolean; gone: boolean; district_id: string }>(
    `SELECT id, is_active, (deleted_at IS NOT NULL) AS gone, district_id FROM centres WHERE id = $1 FOR SHARE`,
    [id],
    db,
  );
  if (!centre || centre.gone) throw invalid('centre_id', 'Centre not found');
  if (!centre.is_active) throw invalid('centre_id', 'This centre is inactive. Choose an active centre.');
  return centre;
}

/*
 * The ID of an active technology, locked while the batch is saved. Technologies are centre-wise: with `centreId`, it must be
 * one the centre offers (a batch keeps its technology while neither changes).
 */
async function technologyId(db: Db, id: string, centreId: string | null): Promise<string> {
  const option = await one<{ id: string; offered: boolean }>(
    `SELECT id, EXISTS (SELECT 1 FROM centre_technologies t WHERE t.option_id = o.id AND t.centre_id = $2::uuid AND t.is_active) AS offered
     FROM program_options o WHERE kind = 'TECHNOLOGY' AND id = $1 AND is_active AND deleted_at IS NULL FOR SHARE`,
    [id, centreId],
    db,
  );
  if (!option) throw invalid('technology', 'Please select a technology.');
  if (centreId && !option.offered) throw invalid('technology', "The batch's centre does not offer this technology.");
  return option.id;
}

function checkDates(start: string | null | undefined, end: string | null | undefined): void {
  if (start && end && end <= start) throw invalid('end_date', 'End date must be after the start date');
}

/* The one district of the selected forms: two are refused, and none while the form requires one. null = no form has one. */
function districtOf(candidates: CandidateRow[], required: boolean): string | null {
  const counted = candidates.filter((c) => required || c.district_id);
  const districts = new Map(counted.map((c) => [c.district_id, c.district ?? 'no district']));
  const [id] = districts.keys();
  if (districts.size === 1 && id) return id;
  if (!districts.size) return null;
  const names = [...districts.values()].sort();
  throw invalid('ids', `All students of a batch must be from one district. Selected: ${names.join(', ')}.`);
}

/*
 * The students a refusal names (AppError.about), by name: only those of the user's centres. One of another centre, like an
 * unknown or deleted id (which lockCandidates does not find), stays in the message's count alone.
 */
const named = (user: PanelUser, refused: CandidateRow[], reason: (c: CandidateRow) => string): RefusedStudent[] =>
  refused
    .filter((c) => inCentres(user.centres, c.centre_id))
    .map((c) => ({ registration_id: c.registration_code, name: c.full_name, reason: reason(c) }))
    .sort((a, b) => a.name.localeCompare(b.name));

/* Of the selected, the approved forms waiting for a batch: refused unless every one is. */
function checkWaiting(user: PanelUser, candidates: CandidateRow[], selected: number): CandidateRow[] {
  const isWaiting = (c: CandidateRow) => c.approval_stage === 'BATCH' && !c.batch_id;
  const waiting = candidates.filter(isWaiting);
  if (waiting.length === selected) return waiting;
  const others = candidates.filter((c) => !isWaiting(c));
  throw AppError.conflict(
    `${people(selected - waiting.length)} of the selected cannot be added: only approved forms waiting for a batch can be.`,
  ).about(
    /* Never which officer level has it: not every user is shown a final approval (program/final-view.ts). */
    named(user, others, (c) => (c.batch_id ? 'Already in a batch' : 'Not approved by the Auditor')),
  );
}

/* Every document of each student verified now; else refused, with the ones still to be verified. */
async function checkVerified(db: Db, user: PanelUser, program: Program, waiting: CandidateRow[]): Promise<void> {
  const unverified = waiting.filter((c) => !allVerified(c));
  if (!unverified.length) return;
  const ids = unverified.map((c) => c.id);
  const left = await unverifiedDocuments(ids, db);
  const order = program.documentOrder();
  const place = (code: string) => order.get(code) ?? 999;
  throw AppError.conflict(
    `${people(unverified.length)} of the selected cannot be added: every document must be verified first.`,
  ).about(
    named(user, unverified, (c) => {
      const codes = (left.get(c.id) ?? []).sort((a, b) => place(a) - place(b));
      return codes.length
        ? `Not verified: ${codes.map((code) => program.documentName(code)).join(', ')}`
        : 'No document uploaded';
    }),
  );
}

/* --------------------------------------------------------------------------------------------------------------- changes */

/* A new batch; it is sent to the first officer level that is on (the Divisional Officer unless that level is off) at once. */
export async function createBatch(req: Request, user: PanelUser, body: CreateBatchBody) {
  checkDates(body.start_date, body.end_date);
  const made = await orNameTaken(() =>
    transaction(async (db) => {
      const selected = body.ids.length;
      if (!inCentres(user.centres, body.centre_id.toLowerCase())) throw invalid('centre_id', 'Centre not found');
      const centre = await checkCentre(db, body.centre_id);
      const technology = await technologyId(db, body.technology, body.centre_id.toLowerCase());
      /* Locked before they are checked: no edit, verification or other batch comes in between. */
      const candidates = await lockCandidates(body.ids, db);
      const program = await loadProgram(db);
      const district = districtOf(candidates, program.requires('district_id')) ?? centre.district_id;
      const { size, name: centreName } = await batchSizeOf(db, body.centre_id);
      /* Made complete: exactly the centre's batch size, never fewer (no free places at the start) nor more. */
      if (selected !== size)
        throw invalid(
          'ids',
          `A batch of ${centreName} must have exactly ${people(size)} (Settings → Batch size); ${selected} selected.`,
        );
      if (await one(`SELECT 1 FROM batches WHERE lower(name) = lower($1) AND deleted_at IS NULL`, [body.name], db))
        throw nameTaken();
      const waiting = checkWaiting(user, candidates, selected);
      const otherCentre = waiting.filter((c) => c.centre_id !== centre.id);
      if (otherCentre.length)
        throw invalid('ids', `${people(otherCentre.length)} of the selected are not students of this centre.`).about(
          named(user, otherCentre, () => `Not a student of ${centreName}`),
        );
      await checkVerified(db, user, program, waiting);
      const made = (await one<{ id: string }>(
        `INSERT INTO batches (name, district_id, centre_id, size, start_date, end_date, delivery_mode, technology_id, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, coalesce($7, 'OFFLINE'), $8, $9, $9) RETURNING id`,
        [
          body.name,
          district,
          body.centre_id,
          size,
          body.start_date ?? null,
          body.end_date ?? null,
          body.delivery_mode ?? null,
          technology,
          user.id,
        ],
        db,
      ))!;
      /* To the first officers' level that is on (program/chain.ts): the Divisional Officer unless that level is off. */
      const entry = entryStage(await holdChain(db));
      await db.query(
        `UPDATE applications SET batch_id = $1, approval_stage = $3, stage_updated_at = now() WHERE id = ANY($2::uuid[])`,
        [made.id, waiting.map((c) => c.id), entry],
      );
      for (const c of waiting) await recordMove(db, { applicationId: c.id, action: 'APPROVE', from: 'BATCH', to: entry, by: user });
      await audit.inTx(db, req, {
        action: 'edp.batch.create',
        resource: 'batch',
        resourceId: made.id,
        actor: actor(user),
        /* students: how many were put in it; size: how many it can hold (Settings → Batch size, kept with the batch). */
        details: { students: waiting.length, size, centreId: body.centre_id, districtId: district },
      });
      return batch(made.id, db);
    }),
  );
  return made;
}

/* Said of started batches too (all their students are approved), so it does not say the batch can still be started. */
export const DETAILS_LOCKED = 'An officer has approved students of this batch: its details can no longer be changed.';

/*
 * Approved by an officer: a student of the batch an officer has approved (a decision in its history) and that was not sent back
 * since to the Auditor or to the first officers' level that is on; or one finally approved. A form moved on because a level was
 * switched off (MOVE) is no approval, nor is the Auditor's sending it on.
 */
export const detailsLocked = async (db: Db, batchId: string): Promise<boolean> =>
  !!(await one(
    `SELECT 1 FROM applications a
     WHERE a.batch_id = $1 AND a.deleted_at IS NULL
       AND (a.approval_stage = 'APPROVED' OR EXISTS (
         SELECT 1 FROM approval_events e
         WHERE e.application_id = a.id AND e.action = 'APPROVE' AND e.from_stage IN ('DIVISION', 'COEP', 'HEAD_OFFICE', 'ADMIN')
           AND e.seq > coalesce((SELECT max(r.seq) FROM approval_events r
                                 WHERE r.application_id = a.id AND r.action = 'REJECT' AND r.to_stage IN ('AUDITOR', $2)), 0)))
     LIMIT 1`,
    [batchId, entryStage(await readChain(db))],
    db,
  ));

/* Changes the batch details, never its students; a technology must still be active. Not once an officer has approved. */
export async function updateBatch(req: Request, user: PanelUser, id: string, body: UpdateBatchBody) {
  const saved = await orNameTaken(() =>
    transaction(async (db) => {
      const before = (await lockBatch(id, db)) && (await findBatch(id, db));
      if (!before) throw AppError.notFound('Batch not found');
      if (await detailsLocked(db, id)) throw AppError.conflict(DETAILS_LOCKED, 'DETAILS_LOCKED');
      const after = {
        name: body.name ?? before.name,
        centre_id: body.centre_id?.toLowerCase() ?? before.centre_id,
        start_date: body.start_date === undefined ? before.start_date : body.start_date,
        end_date: body.end_date === undefined ? before.end_date : body.end_date,
        delivery_mode: body.delivery_mode ?? before.delivery_mode,
        technology_id: before.technology_id,
      };
      checkDates(after.start_date, after.end_date);
      if (after.centre_id !== before.centre_id) {
        /* Only to one of the user's centres, and its students must be of that centre (a batch's students are its centre's). */
        if (!inCentres(user.centres, after.centre_id)) throw invalid('centre_id', 'Centre not found');
        await checkCentre(db, after.centre_id);
        const others = await one<{ n: number }>(
          `SELECT count(*)::int AS n FROM applications p JOIN student_accounts a ON a.id = p.account_id
           WHERE p.batch_id = $1 AND p.deleted_at IS NULL AND a.centre_id IS DISTINCT FROM $2::uuid`,
          [id, after.centre_id],
          db,
        );
        if (others!.n)
          throw AppError.conflict(
            `${people(others!.n)} of this batch ${others!.n === 1 ? 'is' : 'are'} not of that centre: a batch can be moved to another centre only without them.`,
            'OTHER_CENTRE',
          );
      }
      const selectedTechnology = body.technology ?? before.technology_id;
      if (!selectedTechnology) throw invalid('technology', 'Please select a technology.');
      const changed = selectedTechnology !== before.technology_id || after.centre_id !== before.centre_id;
      after.technology_id = await technologyId(db, selectedTechnology, changed ? after.centre_id : null);

      const fields = (Object.keys(after) as (keyof typeof after)[]).filter((k) => after[k] !== before[k]);
      if (!fields.length) return batch(id, db);
      await db.query(
        `UPDATE batches SET name = $2, centre_id = $3, start_date = $4, end_date = $5, delivery_mode = $6, technology_id = $7,
           updated_by = $8 WHERE id = $1`,
        [id, after.name, after.centre_id, after.start_date, after.end_date, after.delivery_mode, after.technology_id, user.id],
      );
      await audit.inTx(db, req, {
        action: 'edp.batch.update',
        resource: 'batch',
        resourceId: id,
        actor: actor(user),
        details: { fields },
      });
      return batch(id, db);
    }),
  );
  return saved;
}

/* --------------------------------------------------------------------------------------------------------- add candidates */

/* How many students a batch holds now (within the caller's lock of it). */
export const studentsIn = async (db: Db, batchId: string): Promise<number> =>
  (await one<{ n: number }>(
    `SELECT count(*)::int AS n FROM applications WHERE batch_id = $1 AND deleted_at IS NULL`,
    [batchId],
    db,
  ))!.n;

/*
 * Add Candidates: fills the free places of a batch that has not started (a student was moved out of it) with approved
 * students waiting for a batch, of its district, every document verified; never beyond its saved size. They go to the
 * first officer level that is on at once, as the students of a new batch do.
 */
export async function addMembers(req: Request, user: PanelUser, id: string, ids: string[]) {
  const saved = await transaction(async (db) => {
    /* The forms first, then the batch: the order every change of a batch keeps. */
    const candidates = await lockCandidates(ids, db);
    if (!(await lockBatch(id, db))) throw AppError.notFound('Batch not found');
    const b = (await findBatch(id, db))!;
    if (b.started_at) throw AppError.conflict('Candidates can be added only before the batch starts.');
    const students = await studentsIn(db, id);
    const free = b.size - students;
    if (free <= 0) throw AppError.conflict(`This batch is complete: it has ${students} of ${b.size} candidates.`);
    if (ids.length > free)
      throw AppError.conflict(
        `Only ${free} more candidate${free === 1 ? '' : 's'} can be added to this batch (${students} of ${b.size}); ${ids.length} selected.`,
      );
    const waiting = checkWaiting(user, candidates, ids.length);
    const program = await loadProgram(db);
    const required = program.requires('district_id');
    const elsewhere = waiting.filter((c) => (c.district_id ? c.district_id !== b.district_id : required));
    if (elsewhere.length)
      throw invalid('ids', `${people(elsewhere.length)} of the selected are not of ${b.district_name}.`).about(
        named(user, elsewhere, (c) => (c.district ? `District: ${c.district}` : 'No district in the form')),
      );
    const otherCentre = waiting.filter((c) => c.centre_id !== b.centre_id);
    if (otherCentre.length)
      throw invalid('ids', `${people(otherCentre.length)} of the selected are not students of ${b.centre_name}.`).about(
        named(user, otherCentre, () => `Not a student of ${b.centre_name}`),
      );
    await checkVerified(db, user, program, waiting);
    const added = waiting.map((c) => c.id);
    const entry = entryStage(await holdChain(db));
    await db.query(
      `UPDATE applications SET batch_id = $1, approval_stage = $3, stage_updated_at = now() WHERE id = ANY($2::uuid[])`,
      [id, added, entry],
    );
    for (const c of added) await recordMove(db, { applicationId: c, action: 'APPROVE', from: 'BATCH', to: entry, by: user });
    await audit.inTx(db, req, {
      action: 'edp.batch.add_members',
      resource: 'batch',
      resourceId: id,
      actor: actor(user),
      details: { added: added.length, applicationIds: added, students: students + added.length, size: b.size },
    });
    return batch(id, db);
  });
  return saved;
}

/* ------------------------------------------------------------------------------------------------------------ start, end */

/* Starting and ending a batch is the Centre Auditor's: the Super Admin oversees it (403), whatever their permissions. */
export const NOT_BY_SUPER_RUN = 'Only the Centre Auditor starts or ends a batch: the Super Admin does not.';

/*
 * Starts a batch, after the Auditor confirmed their e-mail and password, with its From and To dates (start_date, end_date:
 * today or later where the program is run, the To date after it). A batch starts once every student in it now is finally
 * approved, however many of its size that is, and only once; it starts now (started_at, the START of batch_runs), and its
 * dates become the ones given, whatever they were. Audited with the dates it had before. Never by the Super Admin.
 */
export async function startBatch(req: Request, user: PanelUser, id: string, body: BatchStartBody) {
  notBySuper(user, NOT_BY_SUPER_RUN);
  await confirmIdentity(user, body.email, body.password);
  if (body.start_date < today()) throw invalid('start_date', 'The start date cannot be before today.');
  return transaction(async (db) => {
    if (!(await lockBatch(id, db))) throw AppError.notFound('Batch not found');
    const b = (await findBatch(id, db))!;
    if (b.started_at) throw AppError.conflict('This batch has already started.');
    /* Every student in it now final approved; its size does not count. */
    const reason = notReady(b, (await batchProgress([id], db)).get(id)!);
    if (reason) throw AppError.conflict(reason);
    const started = await one<{ at: Date }>(
      `UPDATE batches SET started_at = now(), started_by = $2, start_date = $3, end_date = $4 WHERE id = $1 RETURNING started_at AS at`,
      [id, user.id, body.start_date, body.end_date],
      db,
    );
    /* The history keeps the dates set at this start. */
    await db.query(
      `INSERT INTO batch_runs (batch_id, action, at, panel_user_id, actor_name, start_date, end_date) VALUES ($1, 'START', $2, $3, $4, $5, $6)`,
      [id, started!.at, user.id, user.name, body.start_date, body.end_date],
    );
    await audit.inTx(db, req, {
      action: 'edp.batch.start',
      resource: 'batch',
      resourceId: id,
      actor: actor(user),
      details: {
        at: started!.at.toISOString(),
        start_date: body.start_date,
        end_date: body.end_date,
        before: { start_date: b.start_date, end_date: b.end_date },
      },
    });
    return batch(id, db);
  });
}

/*
 * Ends an ongoing batch, after the Auditor confirmed their e-mail and password; only once. A batch is not ended early: not
 * before its end date (endsFrom). The Auditor gives the day it ended, from that end date up to today (the end date set at the
 * start, as the form offers it, or a later day); it becomes the batch's end date. The end is recorded now (ended_at, the END
 * of batch_runs, with the batch's dates), and audited with the end date it had before.
 */
export async function endBatch(req: Request, user: PanelUser, id: string, body: BatchRunBody) {
  notBySuper(user, NOT_BY_SUPER_RUN);
  await confirmIdentity(user, body.email, body.password);
  return transaction(async (db) => {
    if (!(await lockBatch(id, db))) throw AppError.notFound('Batch not found');
    const b = (await findBatch(id, db))!;
    if (!b.started_at) throw AppError.conflict('This batch has not started yet.');
    if (b.ended_at) throw AppError.conflict('This batch has already ended.');
    const from = endsFrom(b)!;
    const now = today();
    if (now < from) throw AppError.conflict(`This batch can be ended from ${dayText(from)}, its end date: a batch is not ended early.`);
    if (body.end_date > now) throw invalid('end_date', 'The end date cannot be after today.');
    if (body.end_date < from)
      throw invalid(
        'end_date',
        b.end_date
          ? `The end date cannot be before ${dayText(from)}, the end date set when the batch started.`
          : `The end date must be after the start date (${dayText(b.start_date ?? from)}).`,
      );
    const ended = await one<{ at: Date }>(
      `UPDATE batches SET ended_at = now(), ended_by = $2, end_date = $3 WHERE id = $1 RETURNING ended_at AS at`,
      [id, user.id, body.end_date],
      db,
    );
    /* The history keeps the batch's dates at this end: its start date, and the end date given now. */
    await db.query(
      `INSERT INTO batch_runs (batch_id, action, at, panel_user_id, actor_name, start_date, end_date) VALUES ($1, 'END', $2, $3, $4, $5, $6)`,
      [id, ended!.at, user.id, user.name, b.start_date, body.end_date],
    );
    await audit.inTx(db, req, {
      action: 'edp.batch.end',
      resource: 'batch',
      resourceId: id,
      actor: actor(user),
      details: { at: ended!.at.toISOString(), end_date: body.end_date, before: { end_date: b.end_date } },
    });
    return batch(id, db);
  });
}
