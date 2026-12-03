import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { pool, rows } from '../../src/db/pool';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { districtId, makeApplication, makeBatch, makeCentre, makePanelUser, PASSWORD, type TestPanelUser } from '../helpers/factory';
import { applicationRow, audits, get, post, setBatchSize, setStage, UNKNOWN_ID } from './helpers';

/*
 * A batch's capacity is the size it was made with (batches.size), whatever Settings say later. Add Candidates
 * (POST /manage/batches/:id/members) fills its free places with approved students waiting for a batch; it starts only when
 * it is complete and every student is final approved.
 */
let admin: TestPanelUser;
let viewer: TestPanelUser;
let centre: string;
beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('ADMIN', { name: 'Program Auditor' });
  viewer = await makePanelUser('VIEWER');
  centre = await makeCentre({ name: 'Nashik Center' });
});
afterAll(closeDatabase);

const batchOf = async (id: string) => (await get(`/manage/batches/${id}`, admin.token)).body.data;
const add = (id: string, ids: string[], token = admin.token) => post(`/manage/batches/${id}/members`, token, { ids });
const start = (id: string) =>
  post(`/manage/batches/${id}/start`, admin.token, { email: admin.email, password: PASSWORD, at: new Date().toISOString() });
const waiting = () => makeApplication('BATCH', { centre, by: admin });
const outbox = () => rows<{ kind: string; batch_id: string; application_id: string | null }>(`SELECT kind, batch_id, application_id FROM link_outbox ORDER BY seq`);

describe('the capacity of a batch', () => {
  it('stays the saved size when Settings change, up or down', async () => {
    await setBatchSize(30);
    const b = await makeBatch({ centre, by: admin, size: 30 });
    for (let i = 0; i < 29; i++) await makeApplication('APPROVED', { centre, by: admin, batch: b });
    const message = 'This batch contains 29 out of 30 candidates. Please add 1 more candidate to complete this batch.';
    for (const size of [30, 40, 10]) {
      await setBatchSize(size);
      const d = await batchOf(b);
      expect(d.size).toBe(30);
      expect(d.capacity).toEqual({ size: 30, students: 29, remaining: 1, complete: false });
      expect(d.run).toMatchObject({ ready: false, ready_reason: message });
      const listed = (await get('/manage/batches', admin.token)).body.data.find((x: { id: string }) => x.id === b);
      expect(listed.capacity).toEqual({ size: 30, students: 29, remaining: 1, complete: false });
    }
    const res = await start(b);
    expect([res.status, res.body.message]).toEqual([409, message]);
  });

  it('says how many more, in the plural too, and complete once full', async () => {
    const b = await makeBatch({ centre, by: admin, size: 3 });
    await makeApplication('APPROVED', { centre, by: admin, batch: b });
    expect((await batchOf(b)).run.ready_reason).toBe(
      'This batch contains 1 out of 3 candidates. Please add 2 more candidates to complete this batch.',
    );
    await makeApplication('APPROVED', { centre, by: admin, batch: b });
    await makeApplication('DIVISION', { centre, by: admin, batch: b });
    const d = await batchOf(b);
    expect(d.capacity).toEqual({ size: 3, students: 3, remaining: 0, complete: true });
    /* Complete, but one is not final approved yet. */
    expect(d.run).toMatchObject({ ready: false, ready_reason: 'A batch starts once every student of it is final approved: 2 of 3 are now.' });
  });
});

describe('POST /manage/batches/:id/members (Add Candidates)', () => {
  it('fills the free place left by a student moved out, by the saved size, and tells Sarthi', async () => {
    await setBatchSize(2);
    const b = await makeBatch({ centre, by: admin, size: 2, name: 'Alpha' });
    const other = await makeBatch({ centre, by: admin, size: 2, name: 'Beta' });
    await makeApplication('APPROVED', { centre, by: admin, batch: b });
    const moved = await makeApplication('RETURNED', { centre, by: admin, batch: b });
    expect((await post(`/manage/applicants/${moved.student.id}/batch`, admin.token, { batch_id: other })).status).toBe(200);
    expect((await batchOf(b)).run.ready_reason).toBe(
      'This batch contains 1 out of 2 candidates. Please add 1 more candidate to complete this batch.',
    );
    /* Settings now say 40: the batch still has one free place only. */
    await setBatchSize(40);
    const [x, y] = [await waiting(), await waiting()];
    let res = await add(b, [x.student.id, y.student.id]);
    expect([res.status, res.body.message]).toEqual([409, 'Only 1 more candidate can be added to this batch (1 of 2); 2 selected.']);

    res = await add(b, [x.student.id]);
    expect(res.status).toBe(200);
    expect(res.body.data.capacity).toEqual({ size: 2, students: 2, remaining: 0, complete: true });
    expect(await applicationRow(x.student.id)).toMatchObject({ batch_id: b, approval_stage: 'DIVISION' });
    expect((await audits('edp.batch.add_members')).map((a) => a.details)).toEqual([
      { added: 1, applicationIds: [x.applicationId], students: 2, size: 2 },
    ]);
    expect((await outbox()).map((m) => [m.kind, m.batch_id, m.application_id])).toEqual([
      ['TRANSFER', other, moved.applicationId],
      ['SUBMIT', b, x.applicationId],
    ]);
    /* Complete now. */
    res = await add(b, [y.student.id]);
    expect([res.status, res.body.message]).toEqual([409, 'This batch is complete: it has 2 of 2 candidates.']);
    expect((await applicationRow(y.student.id)).batch_id).toBeNull();
  });

  it('takes only approved forms waiting for a batch, of the batch’s district, with every document verified', async () => {
    const b = await makeBatch({ centre, by: admin, size: 10 });
    const inBatch = await makeApplication('DIVISION', { centre, by: admin, batch: await makeBatch({ centre, by: admin, size: 5 }) });
    const notApproved = await makeApplication('VERIFIED_DOCS', { centre, by: admin });
    const pune = await makeApplication('BATCH', {
      centre: await makeCentre({ district: 'PUN' }),
      by: admin,
      values: { district_id: await districtId('PUN') },
    });
    const unverified = await waiting();
    await pool.query(`DELETE FROM document_checks WHERE application_id = $1`, [unverified.applicationId]);

    for (const s of [inBatch, notApproved]) {
      const res = await add(b, [s.student.id]);
      expect([res.status, res.body.message]).toEqual([
        409,
        '1 student of the selected cannot be added: only approved forms waiting for a batch can be.',
      ]);
    }
    expect((await add(b, [UNKNOWN_ID])).status).toBe(409);
    let res = await add(b, [pune.student.id]);
    expect(res.status).toBe(422);
    res = await add(b, [unverified.student.id]);
    expect([res.status, res.body.message]).toEqual([409, '1 student of the selected cannot be added: every document must be verified first.']);
    expect((await add(b, [])).status).toBe(422);
    expect(await outbox()).toEqual([]);
    expect((await batchOf(b)).capacity.students).toBe(0);
  });

  it('not to a started batch, by an ADMIN only, to a known batch', async () => {
    const b = await makeBatch({ centre, by: admin, size: 2 });
    const s = await waiting();
    expect((await add(b, [s.student.id], viewer.token)).status).toBe(403);
    expect((await add(UNKNOWN_ID, [s.student.id])).status).toBe(404);
    await pool.query(`UPDATE batches SET started_at = now(), started_by = $2 WHERE id = $1`, [b, admin.id]);
    const res = await add(b, [s.student.id]);
    expect([res.status, res.body.message]).toEqual([409, 'Candidates can be added only before the batch starts.']);
  });

  it('two additions into the last free place at the same moment: one gets it', async () => {
    const b = await makeBatch({ centre, by: admin, size: 1 });
    const [x, y] = [await waiting(), await waiting()];
    const results = await Promise.all([add(b, [x.student.id]), add(b, [y.student.id])]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await batchOf(b)).capacity).toEqual({ size: 1, students: 1, remaining: 0, complete: true });
  });
});

describe('starting a batch', () => {
  it('only when it has as many students as its saved size and all are final approved', async () => {
    const b = await makeBatch({ centre, by: admin, size: 2 });
    const first = await makeApplication('DIVISION', { centre, by: admin, batch: b });
    await setStage(first.student.id, 'APPROVED');
    let res = await start(b);
    expect([res.status, res.body.message]).toEqual([
      409,
      'This batch contains 1 out of 2 candidates. Please add 1 more candidate to complete this batch.',
    ]);
    const second = await makeApplication('DIVISION', { centre, by: admin, batch: b });
    res = await start(b);
    expect([res.status, res.body.message]).toEqual([409, 'A batch starts once every student of it is final approved: 1 of 2 are now.']);
    await setStage(second.student.id, 'APPROVED');
    expect((await batchOf(b)).run).toMatchObject({ ready: true, ready_reason: null });
    expect((await start(b)).status).toBe(200);
  });
});
