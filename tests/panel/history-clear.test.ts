import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { one, pool, rows } from '../../src/db/pool';
import { mailer } from '../../src/services/mailer';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { makeApplication, makeBatch, makeCentre, makePanelUser, request, type TestPanelUser } from '../helpers/factory';
import { audits, get, post, put, setStage, UNKNOWN_ID } from './helpers';

/*
 * Clear History (POST /manage/applicants/:id/history/clear): an ADMIN soft-clears the approval and rejection history of a form
 * that is back with the Auditor. Nothing is deleted; the stage, batch, form, documents and the active rejection reason stay.
 */
let admin: TestPanelUser;
let viewer: TestPanelUser;
let centre: string;
let batch: string;
beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('ADMIN', { name: 'Program Auditor' });
  viewer = await makePanelUser('VIEWER');
  centre = await makeCentre({ name: 'Nashik Center' });
  batch = await makeBatch({ centre, by: admin, size: 30 });
});
afterEach(() => vi.restoreAllMocks());
afterAll(closeDatabase);

const clear = (id: string, token = admin.token, body: object = {}) => post(`/manage/applicants/${id}/history/clear`, token, body);
const detail = async (id: string, token = admin.token) => (await get(`/manage/applicants/${id}`, token)).body.data;
const allEvents = (applicationId: string) =>
  rows<{ action: string; reason: string | null; cleared_at: Date | null; history_clear_id: string | null }>(
    `SELECT action, reason, cleared_at, history_clear_id FROM approval_events WHERE application_id = $1 ORDER BY seq`,
    [applicationId],
  );
const outbox = () =>
  rows<{ kind: string; batch_id: string; application_id: string | null }>(
    `SELECT kind, batch_id, application_id FROM link_outbox ORDER BY seq`,
  );
const sendBackToCandidate = async (id: string) => {
  await put(`/manage/centres/${centre}/settings/rejection`, admin.token, { enabled: true });
  vi.spyOn(mailer, 'sendFormReturned').mockResolvedValue('SENT');
  const res = await post(`/manage/applicants/${id}/return`, admin.token, { reason: 'The Aadhaar card photo is not readable' });
  expect(res.status).toBe(200);
};
const resubmit = (token: string) => request('post', '/application/resubmit', token);

describe('clearing the history of a student sent back by the Divisional Officer', () => {
  it('soft-clears every level, keeps the stage, batch and active rejection reason, and the next approval is a fresh one', async () => {
    const s = await makeApplication('RETURNED', { centre, by: admin, batch });
    const other = await makeApplication('RETURNED', { centre, by: admin, batch });

    let d = await detail(s.student.id);
    expect(d.approval.actions).toEqual({
      clear_history: { allowed: true, reason: null },
      change_batch: { allowed: true, reason: null },
    });
    expect(d.approval.reason_required).toBe(true);
    expect(d.history).toHaveLength(3);
    expect(d.history_clears).toEqual([]);

    const res = await clear(s.student.id);
    expect([res.status, res.body.data]).toEqual([200, { events: 3, returns: 0 }]);

    d = await detail(s.student.id);
    /* Nothing of it is shown any more … */
    expect(d.history).toEqual([]);
    expect(d.approval.last_event).toBeNull();
    expect(d.approval.reason_required).toBe(false);
    /* … but the stage, batch and the reason it has to be corrected stay. */
    expect(d.approval.stage).toBeNull();
    expect(d.approval.batch).toMatchObject({ id: batch });
    expect(d.active_rejection).toMatchObject({ reason: 'Photo is not clear', from: { stage: 'DIVISION' }, by: 'Test Officer' });
    expect(d.approval.actions.clear_history).toEqual({
      allowed: false,
      reason: 'There is no approval or rejection history to clear.',
    });
    expect(d.approval.actions.change_batch.allowed).toBe(true);
    /* Who cleared it and when: the ADMIN sees it, a viewer does not. */
    expect(d.history_clears).toEqual([{ at: expect.any(String), by: 'Program Auditor' }]);
    const seen = await detail(s.student.id, viewer.token);
    expect(seen).not.toHaveProperty('history_clears');
    expect(seen.history).toEqual([]);

    /* Kept, not deleted: every row is still there, marked with the one clear. */
    const kept = await allEvents(s.applicationId);
    expect(kept).toHaveLength(3);
    expect(new Set(kept.map((e) => e.history_clear_id)).size).toBe(1);
    expect(kept.every((e) => e.cleared_at !== null)).toBe(true);
    const record = await one<{ events: number; returns: number; actor_name: string }>(
      `SELECT events, returns, actor_name FROM history_clears WHERE application_id = $1`,
      [s.applicationId],
    );
    expect(record).toEqual({ events: 3, returns: 0, actor_name: 'Program Auditor' });
    expect((await audits('edp.application.history_clear')).map((a) => [a.resource_id, a.details])).toEqual([
      [s.student.id, { applicationId: s.applicationId, clear: kept[0]!.history_clear_id, events: 3, returns: 0 }],
    ]);
    /* Sarthi is told under the student's batch. */
    expect(await outbox()).toEqual([{ kind: 'CLEAR', batch_id: batch, application_id: s.applicationId }]);

    /* The other student of the batch is untouched. */
    expect((await allEvents(other.applicationId)).every((e) => e.cleared_at === null)).toBe(true);
    expect((await detail(other.student.id)).history).toHaveLength(3);

    /* Twice: nothing more to clear. */
    const again = await clear(s.student.id);
    expect([again.status, again.body.error.code, again.body.message]).toEqual([
      409,
      'NOT_ALLOWED_NOW',
      'There is no approval or rejection history to clear.',
    ]);

    /* Approved again without a reason: it is a first approval now, and goes to the Divisional Officer with a fresh history. */
    const approved = await post(`/manage/applicants/${s.student.id}/approve`, admin.token, {});
    expect(approved.status).toBe(200);
    d = await detail(s.student.id);
    expect(d.approval.stage).toBe('DIVISION');
    expect(d.history.map((h: { action: string }) => h.action)).toEqual(['APPROVE']);
    expect(d.active_rejection).toBeNull();
    expect((await outbox()).map((m) => m.kind)).toEqual(['CLEAR', 'RESUBMIT']);
  });

  it('is refused at every other stage, with the reason', async () => {
    const at = async (state: 'DIVISION' | 'APPROVED' | 'BATCH' | 'VERIFIED_DOCS', stage?: string) => {
      const s = await makeApplication(state, { centre, by: admin, batch: ['DIVISION', 'APPROVED'].includes(state) ? batch : undefined });
      if (stage) await setStage(s.student.id, stage);
      return s;
    };
    const cases: [Awaited<ReturnType<typeof at>>, string][] = [
      [await at('DIVISION'), 'This application is currently under Divisional Officer approval.'],
      [await at('DIVISION', 'COEP'), 'This application is currently under COEP approval.'],
      [await at('DIVISION', 'HEAD_OFFICE'), 'This application is currently under Head Officer approval.'],
      [await at('DIVISION', 'ADMIN'), 'This application is currently under Super Admin approval.'],
      [await at('APPROVED'), 'This application has final approval and is locked.'],
      [await at('BATCH'), 'This application is approved and waiting for a batch.'],
      [await at('VERIFIED_DOCS'), 'There is no approval or rejection history to clear.'],
    ];
    for (const [s, reason] of cases) {
      const d = await detail(s.student.id);
      expect(d.approval.actions.clear_history).toEqual({ allowed: false, reason });
      const res = await clear(s.student.id);
      expect([res.status, res.body.error.code, res.body.message]).toEqual([409, 'NOT_ALLOWED_NOW', reason]);
      expect((await allEvents(s.applicationId)).every((e) => e.cleared_at === null)).toBe(true);
    }
    const draft = await makeApplication('DRAFT', { centre });
    expect((await clear(draft.student.id)).status).toBe(409);
    expect(await rows(`SELECT 1 FROM history_clears`)).toEqual([]);
    expect(await outbox()).toEqual([]);
  });

  it('is for an ADMIN only, of a known student, with an empty body', async () => {
    const s = await makeApplication('RETURNED', { centre, by: admin, batch });
    expect((await clear(s.student.id, viewer.token)).status).toBe(403);
    expect((await request('post', `/manage/applicants/${s.student.id}/history/clear`)).status).toBe(401);
    expect((await clear(UNKNOWN_ID)).status).toBe(404);
    expect((await clear('not-a-uuid')).status).toBe(404);
    expect((await clear(s.student.id, admin.token, { all: true })).status).toBe(422);
    expect((await allEvents(s.applicationId)).every((e) => e.cleared_at === null)).toBe(true);
  });

  it('two clears at the same moment: one clears, the other finds nothing left', async () => {
    const s = await makeApplication('RETURNED', { centre, by: admin, batch });
    const results = await Promise.all([clear(s.student.id), clear(s.student.id)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await rows(`SELECT 1 FROM history_clears`)).toHaveLength(1);
    expect((await outbox()).map((m) => m.kind)).toEqual(['CLEAR']);
  });

  it('keeps a cleared row as it is: it cannot be changed, un-cleared or deleted, and an uncleared one stays append-only', async () => {
    const s = await makeApplication('RETURNED', { centre, by: admin, batch });
    const kept = await makeApplication('RETURNED', { centre, by: admin, batch });
    await clear(s.student.id);
    for (const sql of [
      `UPDATE approval_events SET reason = 'changed' WHERE application_id = $1`,
      `UPDATE approval_events SET cleared_at = NULL, history_clear_id = NULL WHERE application_id = $1`,
      `UPDATE approval_events SET cleared_at = now() WHERE application_id = $1`,
      `DELETE FROM approval_events WHERE application_id = $1`,
      `DELETE FROM history_clears WHERE application_id = $1`,
      `UPDATE history_clears SET events = 0 WHERE application_id = $1`,
    ])
      await expect(pool.query(sql, [s.applicationId])).rejects.toThrow(/append-only/);
    /* An uncleared row only takes a clear, nothing else with it. */
    await expect(pool.query(`UPDATE approval_events SET reason = 'changed' WHERE application_id = $1`, [kept.applicationId])).rejects.toThrow(
      /append-only/,
    );
    await expect(
      pool.query(`UPDATE approval_events SET cleared_at = now(), history_clear_id = gen_random_uuid() WHERE application_id = $1`, [
        kept.applicationId,
      ]),
    ).rejects.toThrow();
  });

  it('a cleared record still cannot be moved to the Trash', async () => {
    const s = await makeApplication('RETURNED', { centre, by: admin, batch });
    await clear(s.student.id);
    const res = await request('delete', `/manage/applicants/${s.student.id}`, admin.token);
    expect([res.status, res.body.error.code]).toEqual([409, 'APPROVED_NOT_DELETABLE']);
  });
});

describe('clearing around a return to the candidate', () => {
  it('not while the candidate corrects it; after their resubmission the closed return is cleared too, the open one never', async () => {
    const s = await makeApplication('RETURNED', { centre, by: admin, batch });
    await sendBackToCandidate(s.student.id);
    let d = await detail(s.student.id);
    expect(d.approval.actions).toEqual({
      clear_history: { allowed: false, reason: 'This application is with the candidate for correction.' },
      change_batch: { allowed: true, reason: null },
    });
    const refused = await clear(s.student.id);
    expect([refused.status, refused.body.message]).toEqual([409, 'This application is with the candidate for correction.']);

    expect((await resubmit(s.student.token)).status).toBe(200);
    d = await detail(s.student.id);
    expect(d.approval.actions.clear_history.allowed).toBe(true);
    const res = await clear(s.student.id);
    expect(res.body.data).toEqual({ events: 3, returns: 1 });
    expect((await get(`/manage/applicants/${s.student.id}/returns`, admin.token)).body.data).toMatchObject({ open: null, returns: [] });
    expect((await detail(s.student.id)).approval.reason_required).toBe(false);
    /* The return row is kept and can no longer be changed. */
    await expect(pool.query(`UPDATE application_returns SET reason = 'x' WHERE application_id = $1`, [s.applicationId])).rejects.toThrow();
    await expect(pool.query(`DELETE FROM application_returns WHERE application_id = $1`, [s.applicationId])).rejects.toThrow();
  });

  it('a form never in a batch, returned by the Auditor and resubmitted, may be cleared; Sarthi is told nothing', async () => {
    const s = await makeApplication('VERIFIED_DOCS', { centre, by: admin });
    await sendBackToCandidate(s.student.id);
    expect((await resubmit(s.student.token)).status).toBe(200);
    let d = await detail(s.student.id);
    expect(d.approval.reason_required).toBe(true);
    expect(d.approval.actions).toEqual({
      clear_history: { allowed: true, reason: null },
      change_batch: { allowed: false, reason: 'This application is not in a batch.' },
    });
    const res = await clear(s.student.id);
    expect([res.status, res.body.data]).toEqual([200, { events: 0, returns: 1 }]);
    d = await detail(s.student.id);
    expect(d.approval.reason_required).toBe(false);
    expect(d.approval.actions.clear_history.allowed).toBe(false);
    expect(await outbox()).toEqual([]);
    /* A first approval again: no reason needed, and it waits for a batch. */
    expect((await post(`/manage/applicants/${s.student.id}/approve`, admin.token, {})).status).toBe(200);
    expect((await detail(s.student.id)).approval.stage).toBe('BATCH');
  });
});

describe('what the connection to Sarthi shows of it', () => {
  it('an ADMIN sees a waiting clear and move as such; a VIEWER as a change of the student’s record', async () => {
    const s = await makeApplication('RETURNED', { centre, by: admin, batch });
    const other = await makeBatch({ centre, by: admin, size: 5 });
    await post(`/manage/applicants/${s.student.id}/batch`, admin.token, { batch_id: other });
    await clear(s.student.id);
    const kinds = async (token: string) =>
      ((await get('/manage/link', token)).body.data.items as { kind: string }[]).map((m) => m.kind);
    expect(await kinds(admin.token)).toEqual(['TRANSFER', 'CLEAR']);
    expect(await kinds(viewer.token)).toEqual(['STUDENT', 'STUDENT']);
  });
});
