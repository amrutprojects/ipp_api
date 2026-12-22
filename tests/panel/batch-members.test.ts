import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { pool, rows } from '../../src/db/pool';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { today } from '../../src/lib/dates';
import { districtId, makeApplication, makeBatch, makeCentre, makePanelUser, PASSWORD, type TestPanelUser } from '../helpers/factory';
import { applicationRow, audits, get, post, setBatchSize, setStage, UNKNOWN_ID } from './helpers';

/*
 * A batch's capacity is the size it was made with (batches.size), whatever Settings say later. Add Candidates
 * (POST /manage/batches/:id/members) may fill its free places with approved students waiting for a batch, never required: it
 * starts once every student in it now is final approved, however many of its size that is.
 */
let admin: TestPanelUser;
/* Starts the batches: the Super Admin does not (batch-runs.test.ts). */
let auditor: TestPanelUser;
let viewer: TestPanelUser;
let centre: string;
beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('ADMIN', { name: 'Program Auditor' });
  auditor = await makePanelUser('CENTRE', { name: 'Centre Auditor' });
  viewer = await makePanelUser('VIEWER');
  centre = await makeCentre({ name: 'Nashik Center' });
});
afterAll(closeDatabase);

const batchOf = async (id: string) => (await get(`/manage/batches/${id}`, admin.token)).body.data;
const add = (id: string, ids: string[], token = admin.token) => post(`/manage/batches/${id}/members`, token, { ids });
const start = (id: string) =>
  post(`/manage/batches/${id}/start`, auditor.token, { email: auditor.email, password: PASSWORD, start_date: today(), end_date: '2099-12-31' });
const waiting = () => makeApplication('BATCH', { centre, by: admin });
const outbox = () => rows<{ kind: string; batch_id: string; application_id: string | null }>(`SELECT kind, batch_id, application_id FROM link_outbox ORDER BY seq`);

describe('the capacity of a batch', () => {
  it('stays the saved size when Settings change, up or down; it starts with the students it has', async () => {
    await setBatchSize(30);
    const b = await makeBatch({ centre, by: admin, size: 30 });
    for (let i = 0; i < 29; i++) await makeApplication('APPROVED', { centre, by: admin, batch: b });
    for (const size of [30, 40, 10]) {
      await setBatchSize(size);
      const d = await batchOf(b);
      expect(d.size).toBe(30);
      expect(d.capacity).toEqual({ size: 30, students: 29, remaining: 1, complete: false });
      expect(d.run).toMatchObject({ ready: true, ready_reason: null });
      const listed = (await get('/manage/batches', admin.token)).body.data.find((x: { id: string }) => x.id === b);
      expect(listed.capacity).toEqual({ size: 30, students: 29, remaining: 1, complete: false });
    }
    expect((await start(b)).status).toBe(200);
  });

  it('is ready with the students it has, and complete once full', async () => {
    const b = await makeBatch({ centre, by: admin, size: 3 });
    expect((await batchOf(b)).run).toMatchObject({ ready: false, ready_reason: 'This batch has no students: add candidates before it can start.' });
    await makeApplication('APPROVED', { centre, by: admin, batch: b });
    expect((await batchOf(b)).run).toMatchObject({ ready: true, ready_reason: null });
    await makeApplication('APPROVED', { centre, by: admin, batch: b });
    await makeApplication('DIVISION', { centre, by: admin, batch: b });
    const d = await batchOf(b);
    expect(d.capacity).toEqual({ size: 3, students: 3, remaining: 0, complete: true });
    /* Complete, but one is not final approved yet. */
    expect(d.run).toMatchObject({ ready: false, ready_reason: 'A batch starts once every student of it is final approved: 2 of 3 are now.' });
  });
});

describe('POST /manage/batches/:id/members (Add Candidates)', () => {
  it('fills the free place left by a student moved out, by the saved size; nothing is queued for Sarthi', async () => {
    await setBatchSize(2);
    const b = await makeBatch({ centre, by: admin, size: 2, name: 'Alpha' });
    const other = await makeBatch({ centre, by: admin, size: 2, name: 'Beta' });
    await makeApplication('APPROVED', { centre, by: admin, batch: b });
    const moved = await makeApplication('RETURNED', { centre, by: admin, batch: b });
    expect((await post(`/manage/applicants/${moved.student.id}/batch`, admin.token, { batch_id: other })).status).toBe(200);
    /* The one left is final approved: it could start now; Add Candidates is not required. */
    expect((await batchOf(b)).run).toMatchObject({ ready: true, ready_reason: null });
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
    expect(await outbox()).toEqual([]);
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

  it('names the students refused, and why; never one of a centre the user may not see', async () => {
    const b = await makeBatch({ centre, by: admin, size: 10 });
    const named = async (a: { student: { first_name: string; last_name: string }; applicationId: string }, reason: string) => ({
      registration_id: (await rows<{ code: string }>(`SELECT registration_code AS code FROM applications WHERE id = $1`, [a.applicationId]))[0]!
        .code,
      name: `${a.student.first_name} Ramesh Testkar ${a.student.last_name}`,
      reason,
    });
    const person = (first_name: string) => ({ account: { first_name, last_name: 'Patil' } });
    const [asha, vijay] = [
      await makeApplication('BATCH', { centre, by: admin, ...person('Asha') }),
      await makeApplication('BATCH', { centre, by: admin, ...person('Vijay') }),
    ];
    for (const s of [asha, vijay])
      await pool.query(`DELETE FROM document_checks WHERE application_id = $1 AND document_code = 'PHOTO'`, [s.applicationId]);
    const photo = (await rows<{ name: string }>(`SELECT name_en AS name FROM program_documents WHERE code = 'PHOTO'`))[0]!.name;
    let res = await add(b, [vijay.student.id, asha.student.id]);
    expect([res.status, res.body.message]).toEqual([
      409,
      '2 students of the selected cannot be added: every document must be verified first.',
    ]);
    expect(res.body.error.students).toEqual([await named(asha, `Not verified: ${photo}`), await named(vijay, `Not verified: ${photo}`)]);

    const inBatch = await makeApplication('DIVISION', { centre, by: admin, batch: b });
    res = await add(b, [inBatch.student.id, UNKNOWN_ID]);
    expect([res.status, res.body.message]).toEqual([
      409,
      '2 students of the selected cannot be added: only approved forms waiting for a batch can be.',
    ]);
    expect(res.body.error.students).toEqual([await named(inBatch, 'Already in a batch')]);

    /* Of another district, or of another centre of the same one. */
    const puneCentre = await makeCentre({ name: 'Pune Center', district: 'PUN' });
    const pune = await makeApplication('BATCH', { centre: puneCentre, by: admin, values: { district_id: await districtId('PUN') } });
    const second = await makeApplication('BATCH', { centre: await makeCentre({ name: 'Second Center' }), by: admin });
    res = await add(b, [pune.student.id]);
    expect([res.status, res.body.error.students]).toEqual([422, [await named(pune, 'District: Pune')]]);
    res = await add(b, [second.student.id]);
    expect([res.status, res.body.error.students]).toEqual([422, [await named(second, 'Not a student of Nashik Center')]]);
    /* The same for an Auditor of this centre alone: how many, not who. */
    const mine = await makePanelUser('CENTRE', { centres: [centre] });
    for (const s of [pune, second]) {
      res = await add(b, [s.student.id], mine.token);
      expect([res.status, res.body.error.details[0].message]).toEqual([422, expect.stringMatching(/^1 student of the selected are not /)]);
      expect(res.body.error).not.toHaveProperty('students');
    }
    expect((await add(b, [asha.student.id], mine.token)).body.error.students).toEqual([await named(asha, `Not verified: ${photo}`)]);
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
  it('once every student in it now is final approved, however many of its size; one back with the Auditor holds it', async () => {
    const b = await makeBatch({ centre, by: admin, size: 3 });
    let res = await start(b);
    expect([res.status, res.body.message]).toEqual([409, 'This batch has no students: add candidates before it can start.']);
    const first = await makeApplication('DIVISION', { centre, by: admin, batch: b });
    await setStage(first.student.id, 'APPROVED');
    const back = await makeApplication('RETURNED', { centre, by: admin, batch: b });
    res = await start(b);
    expect([res.status, res.body.message]).toEqual([
      409,
      'A batch starts once every student of it is final approved: 1 of 2 are now. 1 student is back with the Auditor, who sends them to the officers again or removes them from the batch.',
    ]);
    /* Removed by the Centre Auditor: the one left starts, 1 of 3. */
    const auditor = await makePanelUser('CENTRE');
    const removed = await post(`/manage/batches/${b}/remove`, auditor.token, { ids: [back.student.id], reason: 'Documents to be corrected' });
    expect(removed.status).toBe(200);
    expect((await batchOf(b)).run).toMatchObject({ ready: true, ready_reason: null });
    expect((await start(b)).status).toBe(200);
  });
});
