import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pool, rows } from '../../src/db/pool';
import { mailer } from '../../src/services/mailer';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { districtId, makeApplication, makeBatch, makeCentre, makePanelUser, request, type TestPanelUser } from '../helpers/factory';
import { applicationRow, audits, get, post, put, setBatchSize, setStage, UNKNOWN_ID } from './helpers';

/*
 * Change Batch (POST /manage/applicants/:id/batch) and the batch transfer history: an ADMIN moves a student who is back with
 * the Auditor to another batch of the same district that has not started and has a free place by its own saved size.
 */
let admin: TestPanelUser;
let viewer: TestPanelUser;
let centre: string;
let from: string;
let to: string;
beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('ADMIN', { name: 'Program Auditor' });
  viewer = await makePanelUser('VIEWER');
  centre = await makeCentre({ name: 'Nashik Center' });
  from = await makeBatch({ centre, by: admin, size: 2, name: 'Alpha' });
  to = await makeBatch({ centre, by: admin, size: 2, name: 'Beta' });
});
afterEach(() => vi.restoreAllMocks());
afterAll(closeDatabase);

const move = (id: string, batchId: string, token = admin.token) => post(`/manage/applicants/${id}/batch`, token, { batch_id: batchId });
const options = (id: string, token = admin.token) => get(`/manage/applicants/${id}/batch-options`, token);
const transfers = (id: string, token = admin.token) => get(`/manage/applicants/${id}/batch-transfers`, token);
const detail = async (id: string) => (await get(`/manage/applicants/${id}`, admin.token)).body.data;
const batchOf = async (id: string) => (await get(`/manage/batches/${id}`, admin.token)).body.data;
const outbox = () =>
  rows<{ kind: string; batch_id: string; application_id: string | null; from_batch_id: string | null }>(
    `SELECT kind, batch_id, application_id, from_batch_id FROM link_outbox ORDER BY seq`,
  );

describe('moving a student sent back by the Divisional Officer', () => {
  it('lists the batches it may go to, moves it, keeps its approval history and records the move', async () => {
    const s = await makeApplication('RETURNED', { centre, by: admin, batch: from });
    await makeApplication('DIVISION', { centre, by: admin, batch: from });
    /* Not offered: full, started, of another district. */
    const full = await makeBatch({ centre, by: admin, size: 1, name: 'Full' });
    await makeApplication('DIVISION', { centre, by: admin, batch: full });
    const started = await makeBatch({ centre, by: admin, size: 5, name: 'Started' });
    await pool.query(`UPDATE batches SET started_at = now(), started_by = $2 WHERE id = $1`, [started, admin.id]);
    const pune = await makeBatch({ centre: await makeCentre({ district: 'PUN' }), by: admin, district: 'PUN', size: 5 });

    const listed = await options(s.student.id);
    expect(listed.status).toBe(200);
    expect(listed.body.data.district).toEqual({ id: expect.any(String), name: 'Nashik' });
    expect(listed.body.data.current).toMatchObject({ id: from, name: 'Alpha', size: 2, students: 2, remaining: 0, status: 'NOT_STARTED' });
    expect(listed.body.data.options.map((b: { id: string }) => b.id)).toEqual([to]);
    expect(listed.body.data.options[0]).toMatchObject({ name: 'Beta', size: 2, students: 0, remaining: 2, final_approved: 0 });
    void pune;

    const before = await detail(s.student.id);
    const res = await move(s.student.id, to);
    expect([res.status, res.body.data]).toEqual([200, { from: { id: from, name: 'Alpha' }, to: { id: to, name: 'Beta' } }]);

    /* Now in the new batch, still with the Auditor, its approval history as it was. */
    const row = await applicationRow(s.student.id);
    expect([row.batch_id, row.approval_stage]).toEqual([to, null]);
    const after = await detail(s.student.id);
    expect(after.history).toEqual(before.history);
    expect(after.active_rejection).toEqual(before.active_rejection);
    expect(after.approval.reason_required).toBe(true);
    expect(after.approval.batch).toMatchObject({ id: to, name: 'Beta' });

    /* Both batches count from where the students are: the old one has a free place, by its saved size. */
    expect((await batchOf(from)).capacity).toEqual({ size: 2, students: 1, remaining: 1, complete: false });
    expect((await batchOf(to)).capacity).toEqual({ size: 2, students: 1, remaining: 1, complete: false });

    const history = await transfers(s.student.id);
    expect(history.body.data).toEqual([
      {
        id: expect.any(String),
        original_batch: { id: from, code: expect.any(String), name: 'Alpha' },
        from_batch: { id: from, code: expect.any(String), name: 'Alpha' },
        to_batch: { id: to, code: expect.any(String), name: 'Beta' },
        by: 'Program Auditor',
        at: expect.any(String),
      },
    ]);
    expect((await audits('edp.application.batch_transfer')).map((a) => a.details)).toEqual([
      { applicationId: s.applicationId, from, to },
    ]);
    /* Sarthi is told under the new batch, with the batch it left. */
    expect(await outbox()).toEqual([{ kind: 'TRANSFER', batch_id: to, application_id: s.applicationId, from_batch_id: from }]);

    /* Approved again: a second approval (its history is kept), to the Divisional Officer of the new batch. */
    expect((await post(`/manage/applicants/${s.student.id}/approve`, admin.token, {})).status).toBe(422);
    expect((await post(`/manage/applicants/${s.student.id}/approve`, admin.token, { reason: 'Photo uploaded again' })).status).toBe(200);
    expect(await applicationRow(s.student.id)).toMatchObject({ batch_id: to, approval_stage: 'DIVISION' });
    expect((await outbox()).map((m) => [m.kind, m.batch_id])).toEqual([
      ['TRANSFER', to],
      ['RESUBMIT', to],
    ]);
  });

  it('keeps the original batch over several moves, oldest first', async () => {
    const third = await makeBatch({ centre, by: admin, size: 2, name: 'Gamma' });
    const s = await makeApplication('RETURNED', { centre, by: admin, batch: from });
    expect((await move(s.student.id, to)).status).toBe(200);
    expect((await move(s.student.id, third)).status).toBe(200);
    expect((await move(s.student.id, from)).status).toBe(200);
    const list = (await transfers(s.student.id)).body.data as { original_batch: { id: string }; from_batch: { id: string }; to_batch: { id: string } }[];
    expect(list.map((t) => [t.original_batch.id, t.from_batch.id, t.to_batch.id])).toEqual([
      [from, from, to],
      [from, to, third],
      [from, third, from],
    ]);
    expect((await outbox()).map((m) => [m.kind, m.from_batch_id, m.batch_id])).toEqual([
      ['TRANSFER', from, to],
      ['TRANSFER', to, third],
      ['TRANSFER', third, from],
    ]);
  });

  it('refuses a full, started, other district, unknown or the same batch, and nothing changes', async () => {
    const s = await makeApplication('RETURNED', { centre, by: admin, batch: from });
    const full = await makeBatch({ centre, by: admin, size: 1, name: 'Full' });
    await makeApplication('DIVISION', { centre, by: admin, batch: full });
    const started = await makeBatch({ centre, by: admin, size: 5, name: 'Started' });
    await pool.query(`UPDATE batches SET started_at = now(), started_by = $2 WHERE id = $1`, [started, admin.id]);
    const pune = await makeBatch({ centre: await makeCentre({ district: 'PUN' }), by: admin, district: 'PUN', size: 5 });

    const cases: [string, number, string, string][] = [
      [full, 409, 'BATCH_FULL', 'This batch is full.'],
      [started, 409, 'BATCH_STARTED', 'This batch has already started: no student can be added to it.'],
      [pune, 409, 'OTHER_DISTRICT', 'A student can be moved only to a batch of their district (Nashik).'],
      [from, 409, 'SAME_BATCH', 'The student is already in this batch.'],
      [UNKNOWN_ID, 404, 'NOT_FOUND', 'Batch not found'],
    ];
    for (const [batchId, status, code, message] of cases) {
      const res = await move(s.student.id, batchId);
      expect([res.status, res.body.error?.code, res.body.message]).toEqual([status, code, message]);
    }
    expect((await post(`/manage/applicants/${s.student.id}/batch`, admin.token, { batch_id: 'x' })).status).toBe(422);
    expect((await post(`/manage/applicants/${s.student.id}/batch`, admin.token, {})).status).toBe(422);
    expect((await applicationRow(s.student.id)).batch_id).toBe(from);
    expect(await rows(`SELECT 1 FROM batch_transfers`)).toEqual([]);
    expect(await outbox()).toEqual([]);
  });

  it('is refused while the student is with an officer, finally approved, waiting for a batch or in none', async () => {
    const division = await makeApplication('DIVISION', { centre, by: admin, batch: from });
    const coep = await makeApplication('DIVISION', { centre, by: admin, batch: from });
    await setStage(coep.student.id, 'COEP');
    const approved = await makeApplication('APPROVED', { centre, by: admin, batch: to });
    const waiting = await makeApplication('BATCH', { centre, by: admin });
    const none = await makeApplication('VERIFIED_DOCS', { centre, by: admin });
    const cases: [typeof division, string][] = [
      [division, 'This application is currently under Divisional Officer approval.'],
      [coep, 'This application is currently under COEP approval.'],
      [approved, 'This application has final approval and is locked.'],
      [waiting, 'This application is approved and waiting for a batch.'],
      [none, 'This application is not in a batch.'],
    ];
    const other = await makeBatch({ centre, by: admin, size: 5 });
    for (const [s, reason] of cases) {
      expect((await detail(s.student.id)).approval.actions.change_batch).toEqual({ allowed: false, reason });
      for (const res of [await move(s.student.id, other), await options(s.student.id)])
        expect([res.status, res.body.error.code, res.body.message]).toEqual([409, 'NOT_ALLOWED_NOW', reason]);
    }
    expect(await rows(`SELECT 1 FROM batch_transfers`)).toEqual([]);
  });

  it('goes by the district of the form now: a student whose district was corrected is offered and moved to batches of the new one', async () => {
    const s = await makeApplication('RETURNED', { centre, by: admin, batch: from });
    /* A batch of the same centre for the new district (another centre's is never offered). */
    const pune = await makeBatch({ centre, by: admin, district: 'PUN', size: 3, name: 'Pune One' });
    await makeBatch({ centre: await makeCentre({ district: 'PUN' }), by: admin, district: 'PUN', size: 3, name: 'Pune Two' });
    await pool.query(`UPDATE applications SET data = jsonb_set(data, '{district_id}', to_jsonb($2::text)) WHERE id = $1`, [
      s.applicationId,
      await districtId('PUN'),
    ]);
    const listed = (await options(s.student.id)).body.data;
    expect(listed.district.name).toBe('Pune');
    expect(listed.current.id).toBe(from);
    expect(listed.options.map((b: { id: string }) => b.id)).toEqual([pune]);
    const refused = await move(s.student.id, to);
    expect([refused.body.error.code, refused.body.message]).toEqual([
      'OTHER_DISTRICT',
      'A student can be moved only to a batch of their district (Pune).',
    ]);
    expect((await move(s.student.id, pune)).status).toBe(200);
    expect(await outbox()).toEqual([{ kind: 'TRANSFER', batch_id: pune, application_id: s.applicationId, from_batch_id: from }]);
  });

  it('moves a student only to a batch of the centre of their batch (OTHER_CENTRE)', async () => {
    const s = await makeApplication('RETURNED', { centre, by: admin, batch: from });
    const elsewhere = await makeBatch({ centre: await makeCentre({ name: 'Other Center' }), by: admin, size: 5, name: 'Elsewhere' });
    expect((await options(s.student.id)).body.data.options.map((b: { id: string }) => b.id)).toEqual([to]);
    const refused = await move(s.student.id, elsewhere);
    expect([refused.status, refused.body.error.code, refused.body.message]).toEqual([
      409,
      'OTHER_CENTRE',
      'A student can be moved only to a batch of the same centre.',
    ]);
    expect((await applicationRow(s.student.id)).batch_id).toBe(from);
    expect(await rows(`SELECT 1 FROM batch_transfers`)).toEqual([]);
  });

  it('is allowed while the candidate corrects the form', async () => {
    const s = await makeApplication('RETURNED', { centre, by: admin, batch: from });
    await put(`/manage/centres/${centre}/settings/rejection`, admin.token, { enabled: true });
    vi.spyOn(mailer, 'sendFormReturned').mockResolvedValue('SENT');
    expect((await post(`/manage/applicants/${s.student.id}/return`, admin.token, { reason: 'Upload the photo again' })).status).toBe(200);
    expect((await move(s.student.id, to)).status).toBe(200);
    expect((await applicationRow(s.student.id)).batch_id).toBe(to);
  });

  it('needs batch_changes.manage; the transfer history too', async () => {
    const s = await makeApplication('RETURNED', { centre, by: admin, batch: from });
    expect((await move(s.student.id, to, viewer.token)).status).toBe(403);
    expect((await options(s.student.id, viewer.token)).status).toBe(403);
    expect((await transfers(s.student.id, viewer.token)).status).toBe(403);
    expect((await request('post', `/manage/applicants/${s.student.id}/batch`)).status).toBe(401);
    expect((await move(UNKNOWN_ID, to)).status).toBe(404);
    expect((await transfers(UNKNOWN_ID)).status).toBe(404);
    /* The student's detail says nothing of moves either way. */
    expect(JSON.stringify((await get(`/manage/applicants/${s.student.id}`, viewer.token)).body.data)).not.toContain('transfer');
  });

  it('two moves into the last free place at the same moment: one gets it', async () => {
    const one = await makeBatch({ centre, by: admin, size: 1, name: 'One place' });
    const [a, b] = [
      await makeApplication('RETURNED', { centre, by: admin, batch: from }),
      await makeApplication('RETURNED', { centre, by: admin, batch: to }),
    ];
    const results = await Promise.all([move(a.student.id, one), move(b.student.id, one)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409)!.body.error.code).toBe('BATCH_FULL');
    expect((await batchOf(one)).capacity).toEqual({ size: 1, students: 1, remaining: 0, complete: true });
    expect(await rows(`SELECT 1 FROM batch_transfers`)).toHaveLength(1);
  });

  it('counts by the size the batch was made with, not the Settings now', async () => {
    const s = await makeApplication('RETURNED', { centre, by: admin, batch: from });
    const small = await makeBatch({ centre, by: admin, size: 1, name: 'Small' });
    await makeApplication('DIVISION', { centre, by: admin, batch: small });
    await setBatchSize(40);
    expect((await options(s.student.id)).body.data.options.map((b: { id: string }) => b.id)).toEqual([to]);
    expect((await move(s.student.id, small)).body.error.code).toBe('BATCH_FULL');
  });

  it('Change Batch and Clear History do not touch each other', async () => {
    const s = await makeApplication('RETURNED', { centre, by: admin, batch: from });
    expect((await move(s.student.id, to)).status).toBe(200);
    expect((await post(`/manage/applicants/${s.student.id}/history/clear`, admin.token, {})).status).toBe(200);
    /* The move is still recorded and the student still in the new batch. */
    expect((await transfers(s.student.id)).body.data).toHaveLength(1);
    expect((await applicationRow(s.student.id)).batch_id).toBe(to);
    /* The history is cleared, and a move after it does not bring it back. */
    expect((await move(s.student.id, from)).status).toBe(200);
    expect((await detail(s.student.id)).history).toEqual([]);
    expect((await outbox()).map((m) => m.kind)).toEqual(['TRANSFER', 'CLEAR', 'TRANSFER']);
  });
});
