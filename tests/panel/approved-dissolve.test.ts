import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../../src/config/env';
import { BUSY } from '../../src/db/append-only';
import { one, pool, rows, transaction } from '../../src/db/pool';
import { today } from '../../src/lib/dates';
import { withoutDateRules } from '../../src/modules/officer/approval-dates.service';
import {
  DISSOLVE_APPROVED_OFF,
  dissolveApprovedBatch,
  NOT_APPROVED_HIDDEN,
  NOT_BY_SUPER_APPROVED,
  NOT_STARTED_APPROVED,
} from '../../src/modules/panel/approved-dissolve.service';
import { closeDatabase, resetDatabase } from '../helpers/db';
import {
  CENTRE_PERMISSIONS,
  districtId,
  makeApplication,
  makeBatch,
  makeCentre,
  makePanelUser,
  PASSWORD,
  type TestApplication,
  type TestPanelUser,
} from '../helpers/factory';
import { applicationRow, detailsOf, eventsOf, get, patch, post, setBatchSize, UNKNOWN_ID } from './helpers';

/*
 * Dissolve approved batch (POST /manage/batches/:id/dissolve-approved, docs/DISSOLVE_APPROVED_BATCH.md): the Centre Auditor
 * permanently deletes a batch every student of which is final approved, with everything recorded about it. The batches here are
 * made and approved through the API, so the history and the audit log are the real ones; every row of every table is compared
 * before and after.
 */
const LEVELS = ['DIVISION', 'COEP', 'HEAD_OFFICE'] as const;
type Level = (typeof LEVELS)[number];
let superAdmin: TestPanelUser;
let auditor: TestPanelUser;
let officers: Record<Level, TestPanelUser>;
let centre: string;
/* env.DISSOLVE_APPROVED_BATCH: on in every test but those of the switch. */
const setSwitch = (on: boolean) => {
  (env as { DISSOLVE_APPROVED_BATCH: boolean }).DISSOLVE_APPROVED_BATCH = on;
};
beforeEach(async () => {
  setSwitch(true);
  await resetDatabase();
  superAdmin = await makePanelUser('ADMIN', { name: 'Super Admin' });
  centre = await makeCentre({ name: 'Nashik Center' });
  auditor = await makePanelUser('CENTRE', { name: 'Centre Auditor', centres: [centre] });
  officers = {
    DIVISION: await makePanelUser({ permissions: ['officer.view', 'officer.division'] }, { name: 'DO' }),
    COEP: await makePanelUser({ permissions: ['officer.view', 'officer.coep'] }, { name: 'COEP' }),
    HEAD_OFFICE: await makePanelUser({ permissions: ['officer.view', 'officer.head_office'] }, { name: 'HO' }),
  };
  await pool.query(`INSERT INTO panel_user_districts (user_id, district_id) VALUES ($1, $2)`, [officers.DIVISION.id, await districtId()]);
});
afterAll(() => {
  setSwitch(false);
  return closeDatabase();
});

/* ------------------------------------------------------------------------------------------------------------- helpers */

const ok = async <T extends { status: number; body: { data?: unknown; message?: string } }>(sent: PromiseLike<T>) => {
  const res = await sent;
  expect(res.status < 300 ? null : [res.status, res.body]).toBeNull();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return res.body.data as any;
};
const sign = (user = auditor) => ({ email: user.email, password: PASSWORD });
const dissolve = (batch: string, body: object = sign(), token = auditor.token) =>
  post(`/manage/batches/${batch}/dissolve-approved`, token, body);
const apps = (list: TestApplication[]) => list.map((s) => s.applicationId);
const accounts = (list: TestApplication[]) => list.map((s) => s.student.id);

/* Students approved by the Auditor, waiting for a batch. */
async function waiting(n: number, by = auditor, at = centre): Promise<TestApplication[]> {
  const list: TestApplication[] = [];
  for (let i = 0; i < n; i++) {
    const s = await makeApplication('VERIFIED_DOCS', { centre: at, by });
    await ok(post(`/manage/applicants/${s.student.id}/approve`, by.token, {}));
    list.push(s);
  }
  return list;
}
async function create(name: string, list: TestApplication[], by = auditor, at = centre): Promise<string> {
  await setBatchSize(list.length, at);
  const technology = (await one<{ id: string }>(`SELECT id FROM program_options WHERE kind = 'TECHNOLOGY' AND code = 'T01'`))!.id;
  const made = await ok(
    post('/manage/batches', by.token, {
      name,
      centre_id: at,
      ids: accounts(list),
      technology,
      start_date: '2099-01-01',
      end_date: '2099-03-31',
    }),
  );
  return made.id as string;
}
const approveBatch = (batch: string, level: Level, body: object = {}) =>
  ok(post(`/manage/officer/batches/${batch}/approve`, officers[level].token, body));
const approveAll = async (batch: string, body: object = {}) => {
  for (const level of LEVELS) await approveBatch(batch, level, body);
};
const approveMany = (ids: string[], level: Level) =>
  ok(post('/manage/officer/approve', officers[level].token, { ids }));
const approveOne = (id: string, level: Level, body: object = {}) =>
  ok(post(`/manage/officer/applications/${id}/approve`, officers[level].token, body));
const reject = (id: string, level: Level) =>
  ok(post(`/manage/officer/applications/${id}/reject`, officers[level].token, { reason: 'Photo is not clear' }));
const sendOn = (s: TestApplication) => ok(post(`/manage/applicants/${s.student.id}/approve`, auditor.token, { reason: 'Corrected' }));
const move = (s: TestApplication, batch: string) => ok(post(`/manage/applicants/${s.student.id}/batch`, auditor.token, { batch_id: batch }));

type Picture = Map<string, string[]>;
/* Every row of every table, as text. Of the panel users without what confirming a password sets (the count of wrong ones). */
async function everything(): Promise<Picture> {
  const tables = await rows<{ t: string }>(`SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`);
  const out: Picture = new Map();
  for (const { t } of tables) {
    const without = t === 'panel_users' ? ` - 'updated_at' - 'failed_logins' - 'failed_window_start'` : '';
    out.set(t, (await rows<{ r: string }>(`SELECT (to_jsonb(x)${without})::text AS r FROM ${t} x ORDER BY 1`)).map((r) => r.r));
  }
  return out;
}
/* What is not the same: per table, the rows gone and the rows new (a changed row is in both). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Rows = any[];
function difference(before: Picture, after: Picture): Record<string, { gone: Rows; made: Rows }> {
  const out: Record<string, { gone: Rows; made: Rows }> = {};
  for (const [t, was] of before) {
    const is = after.get(t)!;
    const [a, b] = [new Set(was), new Set(is)];
    const gone = was.filter((r) => !b.has(r)).map((r) => JSON.parse(r));
    const made = is.filter((r) => !a.has(r)).map((r) => JSON.parse(r));
    if (gone.length || made.length) out[t] = { gone, made };
  }
  return out;
}
/* No row of any table names the batch any more: not its id, nor its code. */
async function expectNoTrace(batch: string, code?: string) {
  for (const [t, list] of await everything())
    expect([t, list.filter((r) => r.includes(batch) || (code && r.includes(`"${code}"`)))]).toEqual([t, []]);
}
/* The students' rows of `applications` changed in these four columns alone. */
function expectOnlyFreed(d: { gone: Rows; made: Rows }, ids: string[]) {
  expect(d.made.map((r) => r.id).sort()).toEqual([...ids].sort());
  for (const after of d.made) {
    const before = d.gone.find((r) => r.id === after.id);
    expect(after).toEqual({
      ...before,
      batch_id: null,
      approval_stage: 'BATCH',
      stage_updated_at: expect.any(String),
      updated_at: expect.any(String),
    });
    expect(after.stage_updated_at).not.toBe(before.stage_updated_at);
  }
}
const steps = async (s: TestApplication) => (await eventsOf(s.student.id)).map((e) => `${e.action} ${e.from_stage}>${e.to_stage}`);
const actionsOf = (list: Rows) => list.map((r) => r.action).sort();
const TRIGGERS = [
  'approval_events_append_only',
  'audit_logs_append_only',
  'batch_removals_append_only',
  'batch_transfers_append_only',
  'history_clears_append_only',
];
async function expectRulesOn() {
  expect(
    await rows(`SELECT tgname, tgenabled FROM pg_trigger WHERE tgname = ANY($1::text[]) ORDER BY tgname`, [TRIGGERS]),
  ).toEqual(TRIGGERS.map((tgname) => ({ tgname, tgenabled: 'O' })));
  for (const t of ['approval_events', 'audit_logs']) await expect(pool.query(`DELETE FROM ${t}`)).rejects.toThrow(/append-only/);
}

/* ------------------------------------------------------------------------------------------------------- what it deletes */

describe('Dissolve approved batch', () => {
  it('deletes the batch and all that was recorded about it, and nothing else; its students wait for a batch again', async () => {
    const [x, y, z] = await waiting(3);
    const others = await waiting(2);
    const batch = await create('Nashik Batch 1', [x, y, z]);
    const other = await create('Nashik Batch 2', others);
    const code = (await one<{ code: string }>(`SELECT code FROM batches WHERE id = $1`, [batch]))!.code;
    await ok(patch(`/manage/batches/${batch}`, auditor.token, { name: 'Nashik Batch One' }));
    /* The Divisional Officer rejects one, who is sent on again; the rest is approved alone, selected with another batch's, and as a whole. */
    await reject(x.applicationId, 'DIVISION');
    await sendOn(x);
    await approveOne(x.applicationId, 'DIVISION', { reason: 'Clear now' });
    await approveMany([y.applicationId, others[0].applicationId, z.applicationId, others[1].applicationId], 'DIVISION');
    await approveMany(apps([x, y]), 'COEP');
    await approveOne(z.applicationId, 'COEP');
    await approveBatch(other, 'COEP');
    await approveBatch(batch, 'HEAD_OFFICE');
    await approveBatch(other, 'HEAD_OFFICE');
    await ok(post('/manage/notifications/read', auditor.token, {}));
    const shared = (await one<{ id: number }>(
      `SELECT id FROM audit_logs WHERE action = 'officer.application.approve_many' ORDER BY id LIMIT 1`,
    ))!.id;

    const before = await everything();
    const res = await dissolve(batch);
    expect([res.status, res.body.message, res.body.data]).toEqual([
      200,
      'Batch dissolved',
      { id: batch, code, name: 'Nashik Batch One', students: 3 },
    ]);
    const d = difference(before, await everything());

    /* These tables alone changed. */
    expect(Object.keys(d).sort()).toEqual([
      'applications',
      'approval_events',
      'audit_logs',
      'batches',
      'panel_notification_reads',
      'panel_notifications',
    ]);
    expectOnlyFreed(d.applications, apps([x, y, z]));
    expect([d.batches.gone.map((b) => b.id), d.batches.made]).toEqual([[batch], []]);
    expect(d.panel_notifications.made).toEqual([]);
    expect(new Set(d.panel_notifications.gone.map((n) => n.batch_id))).toEqual(new Set([batch]));
    expect(d.panel_notification_reads.gone).toHaveLength(d.panel_notifications.gone.length);
    /* Of the history: 9 of the first (sent, rejected, sent on, 3 approvals), 4 of the others. The Auditor's approval stays. */
    expect(d.approval_events.made).toEqual([]);
    expect(d.approval_events.gone).toHaveLength(6 + 4 + 4);
    for (const s of [x, y, z]) expect(await steps(s)).toEqual(['APPROVE AUDITOR>BATCH']);
    /* Of the audit log: the shared row lost this batch's two; the rest is gone whole. */
    expect(d.audit_logs.made).toHaveLength(1);
    const was = d.audit_logs.gone.find((r) => r.id === shared);
    expect(was.details).toEqual({
      approved: 4,
      skipped: 0,
      applicationIds: expect.arrayContaining(apps([y, z, ...others])),
    });
    expect(d.audit_logs.made[0]).toEqual({
      ...was,
      details: { approved: 2, skipped: 0, applicationIds: was.details.applicationIds.filter((a: string) => apps(others).includes(a)) },
    });
    expect(actionsOf(d.audit_logs.gone.filter((r) => r.id !== shared))).toEqual([
      'edp.batch.create',
      'edp.batch.update',
      'officer.application.approve',
      'officer.application.approve',
      'officer.application.approve_many',
      'officer.application.reject',
      'officer.batch.approve',
    ]);
    await expectNoTrace(batch, code);
    await expectRulesOn();
  });

  it('is in no list, page, count or file after it, for the centre and the officers', async () => {
    const list = await waiting(2);
    const batch = await create('To dissolve', list);
    const kept = await create('Kept', await waiting(1));
    await approveAll(batch);
    await approveAll(kept);
    await ok(dissolve(batch));

    expect((await ok(get('/manage/batches', auditor.token))).map((b: { id: string }) => b.id)).toEqual([kept]);
    for (const path of ['', '/export.xlsx', '/export.pdf']) expect((await get(`/manage/batches/${batch}${path}`, auditor.token)).status).toBe(404);
    for (const token of [superAdmin.token, ...LEVELS.map((l) => officers[l].token)]) {
      expect((await get(`/manage/officer/batches/${batch}`, token)).status).toBe(404);
      expect((await get(`/manage/officer/applications/${list[0].applicationId}`, token)).status).toBe(404);
      expect((await ok(get('/manage/officer/batches', token))).map((b: { id: string }) => b.id)).toEqual([kept]);
      expect(await ok(get('/manage/officer/applications?view=ALL', token))).toHaveLength(1);
      expect((await ok(get('/manage/officer/summary', token))).counts.APPROVED).toBe(1);
      expect(await ok(get('/manage/officer/dashboard', token))).toMatchObject({
        pipeline: { received: 1, finalApproved: 1 },
        batches: { total: 1 },
      });
    }
    const bell = await ok(get('/manage/notifications', auditor.token));
    expect(new Set(bell.map((n: { batch: { id: string } }) => n.batch.id))).toEqual(new Set([kept]));
    expect((await ok(get('/manage/dashboard', auditor.token))).final).toEqual({ VERIFIED: 1, NOT_VERIFIED: 2 });

    /* The students: submitted, approved, waiting for a batch, with the Auditor's approval alone in their history. */
    const page = await ok(get(`/manage/applicants/${list[0].student.id}`, auditor.token));
    expect(page.approval).toMatchObject({
      stage: 'BATCH',
      stage_label: 'Approved: waiting for a batch',
      batch: null,
      register_id: null,
      approved_by: 'Centre Auditor',
    });
    expect(page.history.map((e: { from: { stage: string }; to: { stage: string } }) => [e.from.stage, e.to.stage])).toEqual([['AUDITOR', 'BATCH']]);
    const free = await ok(get('/manage/applicants?application_stage=BATCH', auditor.token));
    expect(free.map((s: { id: string; can_batch: boolean }) => [s.id, s.can_batch]).sort()).toEqual(accounts(list).map((id) => [id, true]).sort());
  });

  it('the students go through every level again in a new batch of the same name, as first approvals', async () => {
    const list = await waiting(2);
    const batch = await create('Same name', list);
    await reject(list[0].applicationId, 'DIVISION');
    await sendOn(list[0]);
    await approveBatch(batch, 'DIVISION', { reason: 'Clear now' });
    await approveBatch(batch, 'COEP');
    await approveBatch(batch, 'HEAD_OFFICE');
    await ok(dissolve(batch));

    const again = await create('Same name', list);
    const fresh = await ok(get(`/manage/batches/${again}`, auditor.token));
    expect(fresh).toMatchObject({ details_locked: false, rejected: 0, stages: { DIVISION: 2 }, coep_approved: 0 });
    expect(fresh.approval_status.lines.map((l: { level: string }) => l.level)).toEqual(['AUDITOR']);
    /* No reason asked at any level: nothing was decided before. */
    await approveAll(again);
    const ready = await ok(get(`/manage/batches/${again}`, auditor.token));
    expect(ready.run.ready).toBe(true);
    await ok(post(`/manage/batches/${again}/start`, auditor.token, { ...sign(), start_date: today(), end_date: '2099-12-31' }));
  });

  it('confirms with the username too', async () => {
    const batch = await create('By username', await waiting(1));
    await approveAll(batch);
    await ok(dissolve(batch, { email: auditor.username, password: PASSWORD }));
  });
});

/* ------------------------------------------------------------------------------------------------ students of other batches */

describe('students who came from or went to another batch', () => {
  it('one moved in keeps the history of the batch before; one moved out keeps everything', async () => {
    const [mover, stays] = await waiting(2);
    const first = await create('First', [mover, stays]);
    const [n1, n2] = await waiting(2);
    const second = await create('Second', [n1, n2]);
    /* Out of Second: n1, sent back and moved to First, where the mover leaves a place. */
    await approveOne(mover.applicationId, 'DIVISION');
    await reject(mover.applicationId, 'COEP');
    await reject(mover.applicationId, 'DIVISION');
    await reject(n1.applicationId, 'DIVISION');
    const third = await makeBatch({ centre, by: auditor, size: 3, name: 'Third' });
    await move(mover, third);
    await move(n1, first);
    await move(mover, second);
    const historyBefore = await steps(mover);
    await sendOn(mover);
    await approveBatch(second, 'DIVISION', { reason: 'Clear now' });
    await approveBatch(second, 'COEP', { reason: 'Clear now' });
    await approveBatch(second, 'HEAD_OFFICE');

    const before = await everything();
    await ok(dissolve(second));
    const d = difference(before, await everything());
    expectOnlyFreed(d.applications, apps([mover, n2]));
    /* The mover's history is as it was when they came. */
    expect(await steps(mover)).toEqual(historyBefore);
    expect(historyBefore).toEqual([
      'APPROVE AUDITOR>BATCH',
      'APPROVE BATCH>DIVISION',
      'APPROVE DIVISION>COEP',
      'REJECT COEP>DIVISION',
      'REJECT DIVISION>AUDITOR',
    ]);
    expect(await steps(n2)).toEqual(['APPROVE AUDITOR>BATCH']);
    /* n1 left Second: form, stage, batch and events untouched, their rejection there too. */
    expect(await steps(n1)).toEqual(['APPROVE AUDITOR>BATCH', 'APPROVE BATCH>DIVISION', 'REJECT DIVISION>AUDITOR']);
    expect(await applicationRow(n1.student.id)).toMatchObject({ batch_id: first, approval_stage: null });
    expect(d.approval_events.gone.every((e) => apps([mover, n2]).includes(e.application_id))).toBe(true);
    /* The moves naming Second go (n1 out of it, the mover into it); First to Third stays. */
    expect(d.batch_transfers.made).toEqual([]);
    expect(await rows(`SELECT from_batch_id, to_batch_id FROM batch_transfers`)).toEqual([{ from_batch_id: first, to_batch_id: third }]);
    expect(actionsOf(d.audit_logs.gone)).toEqual([
      'edp.application.batch_transfer',
      'edp.application.batch_transfer',
      'edp.batch.create',
      'officer.batch.approve',
      'officer.batch.approve',
      'officer.batch.approve',
    ]);
    expect(d.audit_logs.made).toEqual([]);
    await expectNoTrace(second);
    /* Both can be put in a batch again. */
    await create('Again', [mover, n2]);
  });

  it('a removal record and Add Candidates of the batch go; the student removed keeps their form and history', async () => {
    const [stays, out] = await waiting(2);
    const batch = await create('With a removal', [stays, out]);
    await reject(out.applicationId, 'DIVISION');
    await ok(post(`/manage/batches/${batch}/remove`, auditor.token, { ids: [out.student.id], reason: 'Not coming any more' }));
    const [added] = await waiting(1);
    await ok(post(`/manage/batches/${batch}/members`, auditor.token, { ids: [added.student.id] }));
    await approveAll(batch);
    /* Of another batch: its removal record stays. */
    const other = await create('Other', await waiting(1));
    const [o] = await rows<{ id: string; account_id: string }>(`SELECT id, account_id FROM applications WHERE batch_id = $1`, [other]);
    await reject(o.id, 'DIVISION');
    await ok(post(`/manage/batches/${other}/remove`, auditor.token, { ids: [o.account_id], reason: 'Not coming any more' }));

    const before = await everything();
    await ok(dissolve(batch));
    const d = difference(before, await everything());
    expectOnlyFreed(d.applications, apps([stays, added]));
    expect(d.batch_removals.gone.map((r) => [r.batch_id, r.application_id])).toEqual([[batch, out.applicationId]]);
    expect(await steps(out)).toHaveLength(3);
    expect(actionsOf(d.audit_logs.gone)).toEqual([
      'edp.batch.add_members',
      'edp.batch.create',
      'edp.batch.remove',
      'officer.batch.approve',
      'officer.batch.approve',
      'officer.batch.approve',
    ]);
    await ok(post(`/manage/applicants/${out.student.id}/approve`, auditor.token, { reason: 'Corrected' }));
    await expectNoTrace(batch);
    await expectRulesOn();
  });

  it('one who was in a batch before, was removed and put in this one keeps what happened there', async () => {
    const [s] = await waiting(1);
    const first = await create('Before', [s]);
    await approveMany([s.applicationId], 'DIVISION');
    await reject(s.applicationId, 'COEP');
    await reject(s.applicationId, 'DIVISION');
    await ok(post(`/manage/batches/${first}/remove`, auditor.token, { ids: [s.student.id], reason: 'To another batch' }));
    await sendOn(s);
    const kept = await steps(s);
    const batch = await create('Now', [s]);
    await approveAll(batch, { reason: 'Clear now' });
    const before = await everything();
    await ok(dissolve(batch));
    expect(await steps(s)).toEqual(kept);
    const d = difference(before, await everything());
    /* The audit rows of the decisions in the first batch stay as well. */
    expect(actionsOf(d.audit_logs.gone)).toEqual(['edp.batch.create', ...Array(3).fill('officer.batch.approve')]);
    expect(d.audit_logs.made).toEqual([]);
  });

  it('a cleared history goes only when it was of this batch alone', async () => {
    const [mover, a] = await waiting(2);
    const first = await create('First', [mover, a]);
    await reject(mover.applicationId, 'DIVISION');
    const clear = (s: TestApplication) => ok(post(`/manage/applicants/${s.student.id}/history/clear`, auditor.token, {}));
    /* Of the first batch: stays. */
    await clear(mover);
    const [b, c] = await waiting(2);
    const second = await create('Second', [b, c]);
    await reject(b.applicationId, 'DIVISION');
    /* Clears the Auditor's approval of b, kept, with what is of the batch: stays with it. */
    await clear(b);
    await sendOn(b);
    await reject(c.applicationId, 'DIVISION');
    /* c goes to the first batch, and the mover comes in their place. */
    await pool.query(`UPDATE batches SET size = 3 WHERE id = $1`, [first]);
    await move(c, first);
    await move(mover, second);
    await sendOn(mover);
    await reject(mover.applicationId, 'DIVISION');
    /* Of this batch alone: goes. */
    await clear(mover);
    await sendOn(mover);
    await approveAll(second, { reason: 'Clear now' });

    const clears = await rows<{ id: string; application_id: string }>(`SELECT id, application_id FROM history_clears ORDER BY seq`);
    expect(clears.map((x) => x.application_id)).toEqual(apps([mover, b, mover]));
    const before = await everything();
    await ok(dissolve(second));
    const d = difference(before, await everything());
    expect(d.history_clears.gone.map((x) => x.id)).toEqual([clears[2].id]);
    expect(await steps(mover)).toEqual(['APPROVE AUDITOR>BATCH', 'APPROVE BATCH>DIVISION', 'REJECT DIVISION>AUDITOR']);
    expect(await steps(b)).toEqual(['APPROVE AUDITOR>BATCH']);
    await expectRulesOn();
  });
});

/* ------------------------------------------------------------------------------------------------------------ older data */

describe('older data', () => {
  const event = (app: string, action: string, from: string, to: string) =>
    pool.query(
      `INSERT INTO approval_events (application_id, action, from_stage, to_stage, reason, actor_kind, actor_name) VALUES ($1, $2, $3, $4, 'Old', 'OFFICER', 'Old Officer')`,
      [app, action, from, to],
    );
  const imported = async (batch: string) => {
    const s = await makeApplication('VERIFIED_DOCS', { centre, by: auditor });
    await pool.query(
      `UPDATE applications SET batch_id = $2, approval_stage = 'APPROVED', approved_at = now(), stage_updated_at = now() WHERE id = $1`,
      [s.applicationId, batch],
    );
    return s;
  };

  it('imported without the step into a batch: the officers’ events go, the Auditor’s stay; none at all is fine too', async () => {
    const batch = await makeBatch({ centre, by: auditor, size: 3 });
    const [s, none] = [await imported(batch), await imported(batch)];
    await event(s.applicationId, 'APPROVE', 'AUDITOR', 'DIVISION');
    await event(s.applicationId, 'APPROVE', 'DIVISION', 'COEP');
    await event(s.applicationId, 'APPROVE', 'COEP', 'APPROVED');
    await ok(dissolve(batch));
    expect(await steps(s)).toEqual(['APPROVE AUDITOR>DIVISION']);
    expect(await steps(none)).toEqual([]);
    expect(await applicationRow(s.student.id)).toMatchObject({ batch_id: null, approval_stage: 'BATCH' });
  });

  it('the same, but known in another batch before: which events are whose cannot be told, so all are kept', async () => {
    const [batch, other] = [await makeBatch({ centre, by: auditor, size: 3 }), await makeBatch({ centre, by: auditor, size: 3 })];
    const s = await imported(batch);
    await event(s.applicationId, 'APPROVE', 'DIVISION', 'COEP');
    await pool.query(
      `INSERT INTO batch_removals (batch_id, application_id, action, reason, panel_user_id, actor_name) VALUES ($1, $2, 'REMOVE', 'Old one', $3, 'A')`,
      [other, s.applicationId, auditor.id],
    );
    await ok(dissolve(batch));
    expect(await steps(s)).toEqual(['APPROVE DIVISION>COEP']);
    expect(await rows(`SELECT batch_id FROM batch_removals`)).toEqual([{ batch_id: other }]);
  });

  it('the messages and decisions of the old link with Sarthi go with the batch; those of others stay', async () => {
    const [s, o] = await waiting(2);
    const decided = async (app: string) =>
      (await one<{ id: string }>(`INSERT INTO link_inbound (id, application_id, action) VALUES (gen_random_uuid(), $1, 'APPROVE') RETURNING id`, [app]))!.id;
    const early = await decided(s.applicationId);
    const batch = await create('Linked', [s]);
    const other = await create('Linked too', [o]);
    await decided(s.applicationId);
    const ofOther = await decided(o.applicationId);
    for (const id of [batch, other]) await pool.query(`INSERT INTO link_outbox (kind, batch_id) VALUES ('BATCH', $1)`, [id]);
    await pool.query(`INSERT INTO link_outbox (kind, batch_id, application_id, from_batch_id) VALUES ('TRANSFER', $1, $2, $3)`, [other, o.applicationId, batch]);
    for (const [app, id] of [[s.applicationId, batch], [o.applicationId, other]]) {
      await pool.query(`INSERT INTO audit_logs (action, resource, resource_id, actor_kind) VALUES ('edp.application.decision', 'application', $1, 'OFFICER')`, [app]);
      await pool.query(`INSERT INTO audit_logs (action, resource, resource_id, actor_kind) VALUES ('edp.link.retry', 'link', $1, 'PANEL')`, [id]);
    }
    await approveAll(batch);
    await ok(dissolve(batch));
    expect((await rows<{ id: string }>(`SELECT id FROM link_inbound`)).map((r) => r.id).sort()).toEqual([early, ofOther].sort());
    expect(await rows(`SELECT kind, batch_id FROM link_outbox`)).toEqual([{ kind: 'BATCH', batch_id: other }]);
    expect(
      await rows(`SELECT action, resource_id FROM audit_logs WHERE action IN ('edp.application.decision', 'edp.link.retry') ORDER BY id`),
    ).toEqual([
      { action: 'edp.application.decision', resource_id: o.applicationId },
      { action: 'edp.link.retry', resource_id: other },
    ]);
    await expectNoTrace(batch);
  });

  it('approvals whose dates were corrected go with their audit rows', async () => {
    const [s] = await waiting(1);
    const batch = await create('Corrected dates', [s]);
    await approveMany([s.applicationId], 'DIVISION');
    await approveOne(s.applicationId, 'COEP');
    await approveBatch(batch, 'HEAD_OFFICE');
    await transaction((db) =>
      withoutDateRules(db, async () => {
        await db.query(`UPDATE approval_events SET created_at = created_at + interval '1 hour' WHERE from_stage = 'HEAD_OFFICE'`);
        await db.query(`UPDATE audit_logs SET created_at = created_at + interval '30 minutes' WHERE action LIKE 'officer.%'`);
      }),
    );
    await ok(dissolve(batch));
    expect(await steps(s)).toEqual(['APPROVE AUDITOR>BATCH']);
    expect(await rows(`SELECT action FROM audit_logs WHERE action LIKE 'officer.%' OR action LIKE 'edp.batch.%'`)).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------------------------- refusals */

describe('refused, with nothing changed', () => {
  /* Every row as before, and the rules of the database on. */
  const unchanged = async (work: () => Promise<void>) => {
    const before = await everything();
    await work();
    expect(difference(before, await everything())).toEqual({});
    await expectRulesOn();
  };

  it('while a student is not final approved, once it started, with no student', async () => {
    const list = await waiting(2);
    const batch = await create('Not yet', list);
    await approveOne(list[0].applicationId, 'DIVISION');
    await approveOne(list[0].applicationId, 'COEP');
    await approveOne(list[0].applicationId, 'HEAD_OFFICE');
    const empty = await makeBatch({ centre, by: auditor, size: 2, name: 'Empty' });
    const running = await create('Running', await waiting(1));
    await approveAll(running);
    await ok(post(`/manage/batches/${running}/start`, auditor.token, { ...sign(), start_date: today(), end_date: '2099-12-31' }));
    const hidden = await makePanelUser({ permissions: CENTRE_PERMISSIONS.filter((p) => p !== 'final_approved.view') }, { centres: [centre] });
    await unchanged(async () => {
      const res = await dissolve(batch);
      expect([res.status, res.body.error.code, res.body.message]).toEqual([
        409,
        'NOT_FINAL_APPROVED',
        'This batch can be dissolved here only while every student of it is final approved: 1 of 2 are now.',
      ]);
      /* Not told of a final approval they may not see. */
      expect((await dissolve(batch, sign(hidden), hidden.token)).body.message).toBe(NOT_APPROVED_HIDDEN);
      const started = await dissolve(running);
      expect([started.status, started.body.message]).toEqual([409, NOT_STARTED_APPROVED]);
      const none = await dissolve(empty);
      expect([none.status, none.body.message]).toEqual([409, expect.stringMatching(/^This batch has no students/)]);
    });
  });

  it('a batch with a run on record, or with a deleted student still in it', async () => {
    const batch = await create('Odd', await waiting(1));
    await approveAll(batch);
    await pool.query(`INSERT INTO batch_runs (batch_id, action, at, panel_user_id, actor_name) VALUES ($1, 'START', now(), $2, 'A')`, [batch, auditor.id]);
    const other = await create('Odd too', await waiting(1));
    await approveAll(other);
    await pool.query(`UPDATE applications SET deleted_at = now() WHERE batch_id = $1`, [other]);
    await unchanged(async () => {
      expect((await dissolve(batch)).body.message).toBe(NOT_STARTED_APPROVED);
      expect((await dissolve(other)).status).toBe(409);
    });
  });

  it('with a wrong password or e-mail, or without them', async () => {
    const batch = await create('Confirm', await waiting(1));
    await approveAll(batch);
    await unchanged(async () => {
      for (const body of [
        { ...sign(), password: 'Wrong1234' },
        { ...sign(), email: officers.COEP.email },
      ]) {
        const res = await dissolve(batch, body);
        expect([res.status, detailsOf(res)]).toEqual([
          422,
          [{ field: 'body.password', message: 'The email or password is not right. Enter the ones you are signed in with.' }],
        ]);
      }
      expect((await dissolve(batch, {})).status).toBe(422);
      /* No reason is taken: nothing would keep it. */
      expect((await dissolve(batch, { ...sign(), reason: 'Because' })).status).toBe(422);
    });
  });

  it('to the Super Admin, without the permission, and at another centre', async () => {
    const batch = await create('Whose', await waiting(1));
    await approveAll(batch);
    const without = await makePanelUser({ permissions: ['batches.view', 'batches.edit', 'batches.run'] }, { centres: [centre] });
    const elsewhere = await makePanelUser('CENTRE', { centres: [await makeCentre({ name: 'Pune Center', district: 'PUN' })] });
    await unchanged(async () => {
      const res = await dissolve(batch, sign(superAdmin), superAdmin.token);
      expect([res.status, res.body.message]).toEqual([403, NOT_BY_SUPER_APPROVED]);
      expect((await dissolve(batch, sign(without), without.token)).status).toBe(403);
      expect((await dissolve(batch, sign(officers.HEAD_OFFICE), officers.HEAD_OFFICE.token)).status).toBe(403);
      expect((await dissolve(batch, sign(elsewhere), elsewhere.token)).status).toBe(404);
      expect((await dissolve(UNKNOWN_ID)).status).toBe(404);
    });
  });

  it('the other Dissolve batch still refuses an approved batch, and this one a batch of rejected students', async () => {
    const batch = await create('Approved', await waiting(1));
    await approveAll(batch);
    const [s] = await waiting(1);
    const back = await create('Rejected', [s]);
    await reject(s.applicationId, 'DIVISION');
    await unchanged(async () => {
      const res = await post(`/manage/batches/${batch}/dissolve`, auditor.token, { reason: 'Not needed any more' });
      expect([res.status, res.body.error.code]).toEqual([409, 'NOT_WITH_AUDITOR']);
      expect((await dissolve(back)).status).toBe(409);
    });
    /* It keeps its records, as ever. */
    await ok(post(`/manage/batches/${back}/dissolve`, auditor.token, { reason: 'Not needed any more' }));
    expect(await rows(`SELECT action, batch_id FROM batch_removals`)).toEqual([{ action: 'DISSOLVE', batch_id: back }]);
    expect(await one(`SELECT (deleted_at IS NOT NULL) AS gone FROM batches WHERE id = $1`, [back])).toEqual({ gone: true });
  });

  it('when something fails half-way', async () => {
    const batch = await create('Fails', await waiting(2));
    await approveAll(batch);
    await pool.query(
      `CREATE FUNCTION test_stop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'stopped by the test'; END $$;
       CREATE TRIGGER test_stop BEFORE DELETE ON batches FOR EACH ROW EXECUTE FUNCTION test_stop()`,
    );
    try {
      await unchanged(async () => {
        expect((await dissolve(batch)).status).toBe(500);
      });
    } finally {
      await pool.query(`DROP TRIGGER test_stop ON batches; DROP FUNCTION test_stop()`);
    }
    /* A row that will not go (as if somebody else took it): all is undone. */
    await pool.query(
      `CREATE FUNCTION test_skip() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
       CREATE TRIGGER test_skip BEFORE DELETE ON panel_notifications FOR EACH ROW EXECUTE FUNCTION test_skip()`,
    );
    try {
      await unchanged(async () => {
        expect((await dissolve(batch)).status).toBe(409);
      });
    } finally {
      await pool.query(`DROP TRIGGER test_skip ON panel_notifications; DROP FUNCTION test_skip()`);
    }
    await ok(dissolve(batch));
  });
});

/* --------------------------------------------------------------------------------------------------------- at the same time */

describe('at the same moment', () => {
  it('waits for others who are saving, and gives up with a message when they do not finish', async () => {
    const batch = await create('Busy', await waiting(1));
    await approveAll(batch);
    const other = await pool.connect();
    try {
      await other.query('BEGIN');
      await other.query(`INSERT INTO audit_logs (action, resource, actor_kind) VALUES ('test.other', 'test', 'SYSTEM')`);
      const res = await dissolve(batch);
      expect([res.status, res.body.message]).toEqual([409, BUSY]);
      expect(await one(`SELECT count(*)::int AS n FROM batches WHERE id = $1`, [batch])).toEqual({ n: 1 });
      const sent = dissolve(batch).then((r) => r);
      await new Promise((r) => setTimeout(r, 700));
      await other.query('COMMIT');
      expect((await sent).status).toBe(200);
    } finally {
      await other.query('ROLLBACK').catch(() => undefined);
      other.release();
    }
    expect(await rows(`SELECT 1 FROM audit_logs WHERE action = 'test.other'`)).toHaveLength(1);
  });

  it('started and dissolved together: exactly one of them happens', async () => {
    const won = { start: 0, dissolve: 0 };
    for (let i = 0; i < 6; i++) {
      const batch = await create(`Race ${i}`, await waiting(1));
      await approveAll(batch);
      const start = () => post(`/manage/batches/${batch}/start`, auditor.token, { ...sign(), start_date: today(), end_date: '2099-12-31' });
      /* Which is sent first takes turns. */
      const first = i % 2 ? start().then((r) => r) : null;
      const [gone, started] = await Promise.all([dissolve(batch).then((r) => r), first ?? start().then((r) => r)]);
      expect([started.status, gone.status].filter((s) => s === 200)).toHaveLength(1);
      if (started.status === 200) {
        won.start++;
        expect(gone.body.message).toBe(NOT_STARTED_APPROVED);
        expect(await one(`SELECT count(*)::int AS n FROM batch_runs WHERE batch_id = $1`, [batch])).toEqual({ n: 1 });
      } else {
        won.dissolve++;
        expect(started.status).toBe(404);
        await expectNoTrace(batch);
      }
    }
    expect(won.start + won.dissolve).toBe(6);
  });

  it('a start that holds the batch first wins', async () => {
    const batch = await create('Start first', await waiting(1));
    await approveAll(batch);
    const other = await pool.connect();
    try {
      await other.query('BEGIN');
      await other.query(`SELECT 1 FROM batches WHERE id = $1 FOR UPDATE`, [batch]);
      const sent = dissolve(batch).then((r) => r);
      await vi.waitFor(
        async () => expect((await one<{ n: number }>(`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`))!.n).toBeGreaterThan(0),
        10_000,
      );
      await other.query(`UPDATE batches SET started_at = now(), started_by = $2 WHERE id = $1`, [batch, auditor.id]);
      await other.query('COMMIT');
      const res = await sent;
      expect([res.status, res.body.message]).toEqual([409, NOT_STARTED_APPROVED]);
    } finally {
      other.release();
    }
  });

  it('two batches sharing audit rows, dissolved together: both go, and so do the rows', async () => {
    const [a, b] = await waiting(2);
    const [one1, two] = [await create('One', [a]), await create('Two', [b])];
    for (const level of LEVELS) await approveMany(apps([a, b]), level);
    const both = await Promise.all([dissolve(one1).then((r) => r), dissolve(two).then((r) => r)]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect(await rows(`SELECT 1 FROM audit_logs WHERE action LIKE 'officer.%' OR action LIKE 'edp.batch.%'`)).toEqual([]);
    await expectRulesOn();
  });
});

describe('the switch DISSOLVE_APPROVED_BATCH', () => {
  /* The setting as the server reads it when it starts. */
  const read = async (value: string | undefined) => {
    vi.resetModules();
    vi.stubEnv('DISSOLVE_APPROVED_BATCH', value);
    try {
      return (await import('../../src/config/env')).env.DISSOLVE_APPROVED_BATCH;
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  };

  it('is on only with "true" or "1"; not set, empty or anything else is off', async () => {
    for (const v of ['true', '1']) expect([v, await read(v)]).toEqual([v, true]);
    for (const v of [undefined, '', ' ', 'false', '0', 'TRUE', 'True', ' true', 'yes', 'on', '2', 'null'])
      expect([v, await read(v)]).toEqual([v, false]);
  });

  it('off: 404 to whoever calls it, whatever they send, and nothing changes; on again, it works', async () => {
    const batch = await create('Morning Batch', await waiting(2));
    await approveAll(batch);
    const without = await makePanelUser({ permissions: CENTRE_PERMISSIONS.filter((p) => p !== 'batches.remove') });
    const before = await everything();
    setSwitch(false);
    const callers: [string | undefined, object][] = [
      [auditor.token, sign()],
      [auditor.token, { ...sign(), password: 'wrong' }],
      [auditor.token, {}],
      [superAdmin.token, sign(superAdmin)],
      [officers.HEAD_OFFICE.token, sign(officers.HEAD_OFFICE)],
      [without.token, sign(without)],
      ['not-a-token', sign()],
      [undefined, sign()],
    ];
    for (const [token, body] of callers) {
      const res = await post(`/manage/batches/${batch}/dissolve-approved`, token as string, body);
      expect([res.status, res.body.message, res.body.error.code]).toEqual([404, DISSOLVE_APPROVED_OFF, 'NOT_FOUND']);
    }
    /* Nor by the service itself, were it called some other way. */
    await expect(dissolveApprovedBatch({ id: auditor.id } as never, batch, sign())).rejects.toMatchObject({ status: 404 });
    expect(difference(before, await everything())).toEqual({});
    await expectRulesOn();
    setSwitch(true);
    expect((await dissolve(batch)).status).toBe(200);
  });

  it('off: the other Dissolve batch works as ever, with its records', async () => {
    setSwitch(false);
    const list = await waiting(2);
    const batch = await create('Morning Batch', list);
    for (const id of apps(list)) await reject(id, 'DIVISION');
    const res = await post(`/manage/batches/${batch}/dissolve`, auditor.token, { reason: 'Forms to be corrected' });
    expect(res.status).toBe(200);
    expect(await rows(`SELECT action, reason FROM batch_removals WHERE batch_id = $1`, [batch])).toEqual([
      { action: 'DISSOLVE', reason: 'Forms to be corrected' },
      { action: 'DISSOLVE', reason: 'Forms to be corrected' },
    ]);
    expect(await one(`SELECT deleted_at IS NOT NULL AS gone FROM batches WHERE id = $1`, [batch])).toEqual({ gone: true });
  });
});
