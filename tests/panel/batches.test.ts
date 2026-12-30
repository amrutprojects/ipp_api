import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { one, pool, rows } from '../../src/db/pool';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { DETAILS_LOCKED } from '../../src/modules/panel/batches.service';
import { finalLevel, readChain } from '../../src/program/chain';
import {
  districtId,
  makeAccount,
  makeApplication,
  makeBatch,
  makeCentre,
  makePanelUser,
  optionId,
  type TestApplication,
  type TestPanelUser,
} from '../helpers/factory';
import {
  applicationRow,
  audits,
  detailsOf,
  eventsOf,
  fieldsOf,
  get,
  patch,
  post,
  put,
  setBatchSize,
  setStage,
  UNKNOWN_ID,
} from './helpers';

let admin: TestPanelUser;
let viewer: TestPanelUser;
let centre: string;
beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('CENTRE', { name: 'Program Auditor' });
  viewer = await makePanelUser('VIEWER');
  centre = await makeCentre({ name: 'Nashik Center', code: 'NC-1' });
});
afterAll(closeDatabase);

let n = 0;
/* Both dates are required on create. */
const DATES = { start_date: '2027-01-04', end_date: '2027-04-04' };
const create = async (ids: string[], over: object = {}, token = admin.token) =>
  post('/manage/batches', token, {
    name: 'New batch ' + ++n,
    centre_id: centre,
    ids,
    ...DATES,
    technology: await optionId('TECHNOLOGY', 'T01'),
    ...over,
  });
const change = (id: string, body: object, token = admin.token) => patch(`/manage/batches/${id}`, token, body);
const waiting = (o: Partial<Parameters<typeof makeApplication>[1]> = {}) => makeApplication('BATCH', { centre, by: admin, ...o });
const idsOf = (list: TestApplication[]) => list.map((a) => a.student.id);
const refusal = (res: Awaited<ReturnType<typeof create>>) => [res.status, res.body.message];
/* The students a refusal names. */
const studentsOf = (res: Awaited<ReturnType<typeof create>>): unknown[] => res.body.error?.students ?? [];
const batches = async () => (await one<{ n: number }>(`SELECT count(*)::int AS n FROM batches`))!.n;

const BATCH_KEYS = [
  'run',
  'capacity',
  'id',
  'code',
  'name',
  'centre',
  'district',
  'students',
  'size',
  'stages',
  'rejected',
  /* "Approved by COEP": how many of its students COEP has approved. */
  'coep_approved',
  /* Batch Approval Status: the latest level that approved all its students, and when. */
  'approval_status',
  'other_centre',
  'start_date',
  'end_date',
  'delivery_mode',
  'technology',
  'created_at',
  'created_by',
  'updated_at',
  'updated_by',
].sort();

describe('POST /manage/batches', () => {
  it('makes a batch of exactly the batch size and sends its students to the Divisional Officer', async () => {
    await setBatchSize(2);
    const a = await waiting({ account: { first_name: 'Zoya', last_name: 'Adhav' } });
    const b = await waiting({
      account: { first_name: 'Anita', last_name: 'Bhosale' },
      values: { technology: 'T08' },
    });
    const res = await create(idsOf([a, b]), {
      name: '  Nashik Batch 1 ',
      start_date: '2026-06-01',
      end_date: '2026-08-31',
      delivery_mode: 'BLENDED',
      technology: await optionId('TECHNOLOGY', 'T01'),
    });
    expect(res.status).toBe(201);
    expect(res.body.message).toBe('Batch created and sent for officer approval');
    const d = res.body.data;
    expect(Object.keys(d).sort()).toEqual([...BATCH_KEYS, 'members', 'runs', 'details_locked'].sort());
    expect(d).toMatchObject({
      id: expect.any(String),
      code: 'IPP-B-0001',
      name: 'Nashik Batch 1',
      centre: { id: centre, name: 'Nashik Center', code: 'NC-1' },
      district: { id: await districtId(), name: 'Nashik' },
      students: 2,
      size: 2,
      stages: { AUDITOR: 0, DIVISION: 2, COEP: 0, HEAD_OFFICE: 0, ADMIN: 0, APPROVED: 0 },
      rejected: 0,
      other_centre: 0,
      start_date: '2026-06-01',
      end_date: '2026-08-31',
      delivery_mode: 'BLENDED',
      technology: { code: 'T01', name: 'Data Analytics & Business Intelligence' },
      created_at: expect.any(String),
      created_by: 'Program Auditor',
      updated_at: expect.any(String),
      updated_by: 'Program Auditor',
    });
    /* By name. */
    expect(d.members.map((m: { name: string }) => m.name)).toEqual(['Anita Ramesh Testkar Bhosale', 'Zoya Ramesh Testkar Adhav']);
    expect(d.members[0]).toEqual({
      id: b.student.id,
      name: 'Anita Ramesh Testkar Bhosale',
      email: b.student.email,
      mobile_number: b.student.mobile,
      registration_id: expect.stringMatching(/^IPP-\d{6}$/),
      register_id: null,
      district: 'Nashik',
      district_id: await districtId(),
      category: 'मराठा',
      centre: 'Nashik Center',
      centre_id: centre,
      technology: 'AI/ML Engineer',
      documents_verified: true,
      final_verified: false,
      approval: {
        stage: 'DIVISION',
        stage_label: 'With Divisional Officer',
        stage_updated_at: expect.any(String),
        approved_at: expect.any(String),
        approved_by: 'Program Auditor',
        last_event: {
          action: 'APPROVE',
          from: { stage: 'BATCH', name: 'Batch' },
          to: { stage: 'DIVISION', name: 'Divisional Officer' },
          reason: null,
          by: 'Program Auditor',
          at: expect.any(String),
        },
        register_id: null,
        batch: { id: d.id, name: 'Nashik Batch 1', district_id: expect.any(String), district: 'Nashik' },
        /* With the Divisional Officer now: not the Auditor's to approve again, so no reason is asked. */
        reason_required: false,
        /* Nor to clear or move now. */
        actions: {
          clear_history: { allowed: false, reason: 'This application is currently under Divisional Officer approval.' },
          change_batch: { allowed: false, reason: 'This application is currently under Divisional Officer approval.' },
        },
      },
    });
    expect((await get(`/manage/batches/${d.id}`, viewer.token)).body.data).toEqual(d);
    for (const s of [a, b]) {
      expect(await applicationRow(s.student.id)).toMatchObject({ approval_stage: 'DIVISION', batch_id: d.id });
      expect((await eventsOf(s.student.id)).map((e) => [e.action, e.from_stage, e.to_stage, e.panel_user_id])).toEqual([
        ['APPROVE', 'AUDITOR', 'BATCH', admin.id],
        ['APPROVE', 'BATCH', 'DIVISION', admin.id],
      ]);
    }
    const [event] = await audits('edp.batch.create');
    expect(event).toMatchObject({
      resource: 'batch',
      resource_id: d.id,
      actor_id: admin.id,
      details: { students: 2, size: 2, centreId: centre },
    });
    expect(JSON.stringify(event)).not.toMatch(/Anita|Zoya/);
  });

  it('requires technology and both dates but no mode; codes go up by one', async () => {
    await setBatchSize(1);
    const first = await create(idsOf([await waiting()]));
    expect(first.body.data).toMatchObject({
      code: 'IPP-B-0001',
      ...DATES,
      delivery_mode: 'OFFLINE',
      technology: { id: await optionId('TECHNOLOGY', 'T01'), code: 'T01' },
      other_centre: 0,
    });
    /* A refused batch uses up no code. */
    expect((await create([UNKNOWN_ID])).status).toBe(409);
    expect((await create(idsOf([await waiting()]), { name: first.body.data.name })).status).toBe(409);
    const noMode = await create(idsOf([await waiting()]), { delivery_mode: null });
    expect(noMode.status).toBe(201);
    expect(noMode.body.data).toMatchObject({ code: 'IPP-B-0002', delivery_mode: 'OFFLINE', ...DATES });
  });

  it('refuses a batch without its start date, its end date or both (null or blank = none), and makes nothing', async () => {
    await setBatchSize(1);
    const ids = idsOf([await waiting()]);
    const start = { field: 'body.start_date', message: 'Start date is required' };
    const end = { field: 'body.end_date', message: 'End date is required' };
    for (const start_date of [undefined, null, '', '  ']) {
      const res = await create(ids, { start_date });
      expect([res.status, detailsOf(res)]).toEqual([422, [start]]);
    }
    for (const end_date of [undefined, null, '']) {
      const res = await create(ids, { end_date });
      expect([res.status, detailsOf(res)]).toEqual([422, [end]]);
    }
    for (const both of [{ start_date: undefined, end_date: undefined }, { start_date: null, end_date: '' }]) {
      const res = await create(ids, both);
      expect([res.status, detailsOf(res)]).toEqual([422, [start, end]]);
    }
    expect(await batches()).toBe(0);
    expect((await create(ids)).status).toBe(201);
  });

  it('has exactly the size that is set now, never fewer nor more, and keeps it', async () => {
    const s = [await waiting(), await waiting(), await waiting(), await waiting()];
    /* Never saved: 30. Fewer is refused: a batch is made complete, and nothing is made. */
    const before = await batches();
    expect(detailsOf(await create(idsOf([s[0]!])))).toEqual([
      { field: 'body.ids', message: 'A batch of Nashik Center must have exactly 30 students (Settings → Batch size); 1 selected.' },
    ]);
    expect(await batches()).toBe(before);
    expect((await applicationRow(s[0]!.student.id))!.approval_stage).toBe('BATCH');
    await setBatchSize(2);
    expect(detailsOf(await create(idsOf(s.slice(1))))).toEqual([
      { field: 'body.ids', message: 'A batch of Nashik Center must have exactly 2 students (Settings → Batch size); 3 selected.' },
    ]);
    const made = await create(idsOf(s.slice(1, 3)));
    expect(made.status).toBe(201);
    expect(made.body.data.capacity).toEqual({ size: 2, students: 2, remaining: 0, complete: true });
    /* The audit row tells how many students were put in, apart from how many it can hold. */
    expect((await audits('edp.batch.create')).find((e) => e.resource_id === made.body.data.id)).toMatchObject({
      details: { students: 2, size: 2 },
    });
    await setBatchSize(1);
    expect((await get(`/manage/batches/${made.body.data.id}`, admin.token)).body.data.size).toBe(2);
    expect(detailsOf(await create(idsOf([s[3]!, await waiting()])))).toEqual([
      { field: 'body.ids', message: 'A batch of Nashik Center must have exactly 1 student (Settings → Batch size); 2 selected.' },
    ]);
    expect((await create(idsOf([s[3]!]))).body.data.size).toBe(1);
  });

  it('a batch with free places (made with fewer before this rule, or one moved out): Add Candidates fills it, and only then can it start', async () => {
    const id = await makeBatch({ centre, by: admin, size: 3 });
    await makeApplication('DIVISION', { centre, by: admin, batch: id });
    const [b, c] = [await waiting(), await waiting()] as const;
    const free = (await get(`/manage/batches/${id}`, admin.token)).body.data;
    expect(free.capacity).toEqual({ size: 3, students: 1, remaining: 2, complete: false });
    /* Its size does not count at the start: the one in it is not final approved yet. */
    expect(free.run.ready_reason).toBe('A batch starts once every student of it is final approved: 0 of 1 are now.');
    const added = await post(`/manage/batches/${id}/members`, admin.token, { ids: idsOf([b, c]) });
    expect(added.status).toBe(200);
    expect(added.body.data.capacity).toEqual({ size: 3, students: 3, remaining: 0, complete: true });
    expect(added.body.data.run.ready_reason).toMatch(/^A batch starts once every student of it is final approved/);
  });

  it('checks what is sent, every problem at once', async () => {
    expect(detailsOf(await post('/manage/batches', admin.token, {}))).toEqual([
      { field: 'body.name', message: 'Batch name is required' },
      { field: 'body.centre_id', message: 'Centre is required' },
      { field: 'body.ids', message: 'Select at least one student' },
      { field: 'body.start_date', message: 'Start date is required' },
      { field: 'body.end_date', message: 'End date is required' },
      { field: 'body.technology', message: 'Please select a technology.' },
    ]);
    const bad = await create([], {
      name: ' x ',
      centre_id: 'abc',
      start_date: '2026-02-30',
      end_date: '31/08/2026',
      delivery_mode: 'EVENING',
      technology: 5,
      members: [],
    });
    expect(bad.status).toBe(422);
    expect(detailsOf(bad)).toEqual([
      { field: 'body.name', message: 'Batch name must be at least 2 characters' },
      { field: 'body.centre_id', message: 'Centre is not valid' },
      { field: 'body.ids', message: 'Select at least one student' },
      { field: 'body.start_date', message: 'Enter a valid start date' },
      { field: 'body.end_date', message: 'Enter a valid end date' },
      { field: 'body.delivery_mode', message: 'Select a valid delivery mode' },
      { field: 'body.technology', message: 'Please select a technology.' },
      { field: 'body.members', message: 'Unknown field' },
    ]);
    const id = UNKNOWN_ID;
    expect(detailsOf(await create([id, id]))).toEqual([{ field: 'body.ids', message: 'Each student may be listed only once' }]);
    const many = Array.from({ length: 101 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    expect(detailsOf(await create(many))).toEqual([{ field: 'body.ids', message: 'At most 100 students at a time' }]);
    expect(detailsOf(await create([id], { name: 'x'.repeat(121) }))).toEqual([
      { field: 'body.name', message: 'Batch name must be at most 120 characters' },
    ]);
    expect(detailsOf(await create([id], { name: 'Batch \u0000' }))).toEqual([
      { field: 'body.name', message: 'Batch name contains characters that cannot be saved' },
    ]);
    expect(detailsOf(await create([id], { technology: '\u0000' }))).toEqual([
      { field: 'body.technology', message: 'Please select a technology.' },
    ]);
    expect(await batches()).toBe(0);
  });

  it('needs an end after the start', async () => {
    await setBatchSize(1);
    const ids = idsOf([await waiting()]);
    for (const end_date of ['2026-06-01', '2026-05-31'])
      expect(detailsOf(await create(ids, { start_date: '2026-06-01', end_date }))).toEqual([
        { field: 'body.end_date', message: 'End date must be after the start date' },
      ]);
    expect((await create(ids, { start_date: '2026-06-01', end_date: '2026-06-02' })).status).toBe(201);
  });

  it.each([
    ['both past', '2020-01-06', '2020-04-06'],
    ['a past start, an end far ahead', '2020-01-06', '2099-12-31'],
    ['both far ahead', '2099-01-05', '2099-04-05'],
  ])('takes any dates: %s', async (_, start_date, end_date) => {
    await setBatchSize(1);
    const res = await create(idsOf([await waiting()]), { start_date, end_date });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ start_date, end_date });
  });

  it('needs an active technology, by its master ID', async () => {
    await setBatchSize(1);
    const ids = idsOf([await waiting()]);
    await pool.query(`UPDATE program_options SET is_active = false WHERE kind = 'TECHNOLOGY' AND code = 'T02'`);
    const deletedTechnology = await optionId('TECHNOLOGY', 'T03');
    await pool.query(
      `UPDATE program_options SET is_active = false, deleted_at = now() WHERE kind = 'TECHNOLOGY' AND code = 'T03'`,
    );
    for (const technology of [await optionId('TECHNOLOGY', 'T02'), deletedTechnology, UNKNOWN_ID, 'T01', 'Male', null, ''])
      expect(detailsOf(await create(ids, { technology }))).toEqual([
        { field: 'body.technology', message: 'Please select a technology.' },
      ]);
    expect((await create(ids, { technology: await optionId('TECHNOLOGY', 'T01') })).status).toBe(201);
  });

  it('needs an active center of the user, of its students; its district does not matter', async () => {
    await setBatchSize(1);
    const ids = idsOf([await waiting()]);
    const off = await makeCentre({ active: false });
    const gone = await makeCentre();
    await pool.query(`UPDATE centres SET is_active = false, deleted_at = now() WHERE id = $1`, [gone]);
    for (const centre_id of [UNKNOWN_ID, gone])
      expect(detailsOf(await create(ids, { centre_id }))).toEqual([{ field: 'body.centre_id', message: 'Centre not found' }]);
    expect(detailsOf(await create(ids, { centre_id: off }))).toEqual([
      { field: 'body.centre_id', message: 'This centre is inactive. Choose an active centre.' },
    ]);
    /* Another centre than the students': refused. */
    const pune = await makeCentre({ district: 'PUN' });
    await setBatchSize(1, pune);
    expect(detailsOf(await create(ids, { centre_id: pune }))).toEqual([
      { field: 'body.ids', message: '1 student of the selected are not students of this centre.' },
    ]);
    /* A centre of another district: the batch is of the students' district. */
    const puneStudent = await waiting({ centre: pune });
    expect((await create(idsOf([puneStudent]), { centre_id: pune })).body.data).toMatchObject({
      district: { name: 'Nashik' },
      centre: { id: pune },
      other_centre: 0,
    });
  });

  it('is of one district', async () => {
    await setBatchSize(2);
    const nashik = await waiting();
    const pune = await waiting({ values: { district_id: await districtId('PUN') } });
    expect(detailsOf(await create(idsOf([nashik, pune])))).toEqual([
      { field: 'body.ids', message: 'All students of a batch must be from one district. Selected: Nashik, Pune.' },
    ]);
    const none = await waiting();
    await pool.query(`UPDATE applications SET data = data - 'district_id' WHERE id = $1`, [none.applicationId]);
    expect(detailsOf(await create(idsOf([nashik, none])))).toEqual([
      { field: 'body.ids', message: 'All students of a batch must be from one district. Selected: Nashik, no district.' },
    ]);
    await setBatchSize(1);
    expect(detailsOf(await create(idsOf([none])))).toEqual([
      { field: 'body.ids', message: 'All students of a batch must be from one district. Selected: no district.' },
    ]);
    expect(await batches()).toBe(0);
  });

  it.each(['is_active', 'required'])('students without a district go with any while it is not required (%s)', async (off) => {
    const rules = async () => (await get(`/manage/centres/${centre}/settings/batch`, admin.token)).body.data;
    await setBatchSize(2);
    expect(await rules()).toMatchObject({ size: 2, district_required: true });
    await pool.query(`UPDATE program_fields SET ${off} = false WHERE key = 'district_id'`);
    expect(await rules()).toMatchObject({ size: 2, district_required: false });
    const [nashik, pune] = [await waiting(), await waiting({ values: { district_id: await districtId('PUN') } })];
    expect(detailsOf(await create(idsOf([nashik, pune])))).toEqual([
      { field: 'body.ids', message: 'All students of a batch must be from one district. Selected: Nashik, Pune.' },
    ]);
    const none = await waiting();
    await pool.query(`UPDATE applications SET data = data - 'district_id' WHERE id = $1`, [none.applicationId]);
    const mixed = await create(idsOf([none, pune]));
    expect([mixed.status, mixed.body.data.district.name]).toEqual([201, 'Pune']);
    /* Only such students: the center's district. */
    const satara = await makeCentre({ district: 'SAT' });
    const alone = await waiting({ centre: satara });
    await pool.query(`UPDATE applications SET data = data - 'district_id' WHERE id = $1`, [alone.applicationId]);
    await setBatchSize(1);
    const of = await create(idsOf([alone]), { centre_id: satara });
    expect([of.status, of.body.data.district.name]).toEqual([201, 'Satara']);
  });

  it('has a name of its own', async () => {
    await setBatchSize(1);
    expect((await create(idsOf([await waiting()]), { name: 'Nashik Batch 1' })).status).toBe(201);
    const ids = idsOf([await waiting()]);
    const twice = await create(ids, { name: ' NASHIK batch 1' });
    expect(refusal(twice)).toEqual([409, 'A batch with this name already exists. Choose another name.']);
    expect(twice.body.error).toMatchObject({
      code: 'CONFLICT',
      details: [{ field: 'body.name', message: 'A batch with this name already exists. Choose another name.' }],
    });
    /* A deleted one's name is free again. */
    await pool.query(`UPDATE batches SET deleted_at = now()`);
    expect((await create(ids, { name: 'Nashik Batch 1' })).status).toBe(201);
  });

  it('takes only approved forms that wait for a batch', async () => {
    const batch = await makeBatch({ centre, by: admin });
    const o = { centre, by: admin, batch };
    const ok = await waiting();
    const message = (people: string) =>
      `${people} of the selected cannot be added: only approved forms waiting for a batch can be.`;
    await setBatchSize(2);
    for (const state of ['MAIN_DONE', 'SUBMITTED', 'VERIFIED_DOCS', 'DIVISION', 'RETURNED', 'APPROVED'] as const) {
      const s = await makeApplication(state, o);
      expect([state, refusal(await create(idsOf([ok, s])))]).toEqual([state, [409, message('1 student')]]);
    }
    expect(refusal(await create([ok.student.id, UNKNOWN_ID]))).toEqual([409, message('1 student')]);
    expect(refusal(await create([(await makeAccount()).id, UNKNOWN_ID]))).toEqual([409, message('2 students')]);
    const deleted = await waiting();
    await pool.query(`UPDATE student_accounts SET deleted_at = now() WHERE id = $1`, [deleted.student.id]);
    expect(refusal(await create(idsOf([ok, deleted])))).toEqual([409, message('1 student')]);
    /* Nothing was saved by any of them. */
    expect(await batches()).toBe(1);
    expect(await applicationRow(ok.student.id)).toMatchObject({ approval_stage: 'BATCH', batch_id: null });
    expect(await eventsOf(ok.student.id)).toHaveLength(1);
  });

  it('takes only forms whose every document is verified now', async () => {
    await setBatchSize(3);
    const s = [await waiting(), await waiting(), await waiting()];
    const undo = (a: TestApplication, verified: boolean) =>
      post(`/manage/applicants/${a.student.id}/documents/PHOTO/verify`, admin.token, { verified });
    expect((await undo(s[0]!, false)).status).toBe(200);
    expect(refusal(await create(idsOf(s)))).toEqual([
      409,
      '1 student of the selected cannot be added: every document must be verified first.',
    ]);
    expect((await undo(s[1]!, false)).status).toBe(200);
    expect(refusal(await create(idsOf(s)))).toEqual([
      409,
      '2 students of the selected cannot be added: every document must be verified first.',
    ]);
    expect(await batches()).toBe(0);
    for (const a of s.slice(0, 2)) await undo(a, true);
    expect((await create(idsOf(s))).status).toBe(201);
  });

  it('names the students whose documents are not verified, and which ones', async () => {
    await setBatchSize(3);
    const asha = await waiting({ account: { first_name: 'Asha', last_name: 'Patil' } });
    const vijay = await waiting({ account: { first_name: 'Vijay', last_name: 'More' } });
    const ok = await waiting();
    const idOf = async (a: TestApplication) =>
      (await one<{ code: string }>(`SELECT registration_code AS code FROM applications WHERE id = $1`, [a.applicationId]))!.code;
    const [photo, signature] = await Promise.all(
      ['PHOTO', 'SIGNATURE'].map(
        async (code) => (await one<{ name: string }>(`SELECT name_en AS name FROM program_documents WHERE code = $1`, [code]))!.name,
      ),
    );
    const uncheck = (a: TestApplication, codes: string[]) =>
      pool.query(`DELETE FROM document_checks WHERE application_id = $1 AND document_code = ANY($2::text[])`, [a.applicationId, codes]);

    /* One student: the documents in the form's order; the status, sentence and code as they were. */
    await uncheck(asha, ['SIGNATURE', 'PHOTO']);
    const first = { registration_id: await idOf(asha), name: 'Asha Ramesh Testkar Patil', reason: `Not verified: ${photo}, ${signature}` };
    const res = await create(idsOf([vijay, asha, ok]));
    expect(refusal(res)).toEqual([409, '1 student of the selected cannot be added: every document must be verified first.']);
    expect(res.body.error).toEqual({ code: 'CONFLICT', requestId: expect.any(String), students: [first] });

    /* Several, by name; one without any document. */
    await pool.query(`DELETE FROM document_checks WHERE application_id = $1`, [vijay.applicationId]);
    await pool.query(`DELETE FROM application_files WHERE application_id = $1`, [vijay.applicationId]);
    expect(studentsOf(await create(idsOf([vijay, asha, ok])))).toEqual([
      first,
      { registration_id: await idOf(vijay), name: 'Vijay Ramesh Testkar More', reason: 'No document uploaded' },
    ]);
    expect(await batches()).toBe(0);
  });

  it('names the students not waiting for a batch; one whose form is not submitted has no registration ID', async () => {
    await setBatchSize(3);
    const inBatch = await makeApplication('APPROVED', { centre, by: admin, batch: await makeBatch({ centre, by: admin }) });
    const draft = await makeApplication('MAIN_DONE', { centre, by: admin, account: { first_name: 'Asha', last_name: 'Patil' } });
    const students = studentsOf(await create(idsOf([await waiting(), inBatch, draft])));
    expect(students).toHaveLength(2);
    expect(students).toContainEqual({ registration_id: null, name: 'Asha Ramesh Testkar Patil', reason: 'Not approved by the Auditor' });
    /* Not that it is finally approved: not every user is shown that. */
    expect(students).toContainEqual(expect.objectContaining({ reason: 'Already in a batch' }));
  });

  it('never names a student the user may not see: another centre’s, an unknown or a deleted one', async () => {
    const mine = await makePanelUser('CENTRE', { centres: [centre] });
    const pune = await makeCentre({ name: 'Pune Center', code: 'PC-1' });
    const own = await waiting({ account: { first_name: 'Asha', last_name: 'Patil' } });
    const other = await waiting({ centre: pune, account: { first_name: 'Hidden', last_name: 'Student' } });
    const deleted = await waiting({ account: { first_name: 'Deleted', last_name: 'Student' } });
    await pool.query(`UPDATE student_accounts SET deleted_at = now() WHERE id = $1`, [deleted.student.id]);
    const hidden = (res: Awaited<ReturnType<typeof create>>) => {
      expect(JSON.stringify(res.body)).not.toMatch(/Hidden|Deleted|IPP-\d/);
      expect(res.body.error).not.toHaveProperty('students');
    };

    /* Waiting for a batch, but of another centre: the number only. */
    await setBatchSize(2);
    let res = await create(idsOf([own, other]), {}, mine.token);
    expect([res.status, detailsOf(res)]).toEqual([
      422,
      [{ field: 'body.ids', message: '1 student of the selected are not students of this centre.' }],
    ]);
    hidden(res);
    /* A user of both centres sees the student, so is told who it is. */
    const both = await makePanelUser('CENTRE', { centres: [centre, pune] });
    expect(studentsOf(await create(idsOf([own, other]), {}, both.token))).toEqual([
      expect.objectContaining({ name: 'Hidden Ramesh Testkar Student', reason: 'Not a student of Nashik Center' }),
    ]);

    /* Not waiting for a batch, of another centre, unknown or deleted: counted, and only the own one is named. */
    const account = { first_name: 'Hidden', last_name: 'Student' };
    const taken = await makeApplication('DIVISION', { centre: pune, by: admin, batch: await makeBatch({ centre: pune, by: admin }), account });
    await setBatchSize(3);
    res = await create([taken.student.id, UNKNOWN_ID, deleted.student.id], {}, mine.token);
    expect(refusal(res)).toEqual([409, '3 students of the selected cannot be added: only approved forms waiting for a batch can be.']);
    hidden(res);
    const notApproved = await makeApplication('SUBMITTED', { centre, by: admin, account: { first_name: 'Vijay', last_name: 'More' } });
    res = await create([notApproved.student.id, taken.student.id, deleted.student.id], {}, mine.token);
    expect(studentsOf(res)).toEqual([expect.objectContaining({ name: 'Vijay Ramesh Testkar More', reason: 'Not approved by the Auditor' })]);
    expect(JSON.stringify(res.body)).not.toMatch(/Hidden|Deleted/);
  });

  it('has as many students as its centre’s own size', async () => {
    const puneCentre = await makeCentre({ name: 'Pune Center', district: 'PUN' });
    const sataraCentre = await makeCentre({ name: 'Satara Center', district: 'SAT' });
    await setBatchSize(1, centre);
    await setBatchSize(3, puneCentre);
    const pune = async () => waiting({ centre: puneCentre, values: { district_id: await districtId('PUN') } });
    const satara = async () => waiting({ centre: sataraCentre, values: { district_id: await districtId('SAT') } });
    const nashik = [await waiting(), await waiting()];
    expect(detailsOf(await create(idsOf(nashik)))).toEqual([
      { field: 'body.ids', message: 'A batch of Nashik Center must have exactly 1 student (Settings → Batch size); 2 selected.' },
    ]);
    expect((await create(idsOf(nashik.slice(0, 1)))).body.data).toMatchObject({ size: 1, district: { name: 'Nashik' } });
    const four = [await pune(), await pune(), await pune(), await pune()];
    expect(detailsOf(await create(idsOf(four), { centre_id: puneCentre }))).toEqual([
      { field: 'body.ids', message: 'A batch of Pune Center must have exactly 3 students (Settings → Batch size); 4 selected.' },
    ]);
    expect((await create(idsOf(four.slice(0, 3)), { centre_id: puneCentre })).body.data).toMatchObject({
      size: 3,
      students: 3,
      district: { name: 'Pune' },
      centre: { id: puneCentre },
    });
    /* A centre that never saved one: the default, 30, which two students do not make. */
    expect(detailsOf(await create(idsOf([await satara(), await satara()]), { centre_id: sataraCentre }))).toEqual([
      { field: 'body.ids', message: 'A batch of Satara Center must have exactly 30 students (Settings → Batch size); 2 selected.' },
    ]);
    /* Changed: a new batch takes the new size; a batch keeps the size it was made with. */
    await setBatchSize(2, centre);
    expect((await create(idsOf([nashik[1]!, await waiting()]))).body.data.size).toBe(2);
    const list = (await get('/manage/batches', admin.token)).body;
    expect(list.data.map((b: { size: number }) => b.size)).toEqual([2, 3, 1]);
  });

  it('students without a district: the district of the center, and the centre’s size', async () => {
    await setBatchSize(2);
    await pool.query(`UPDATE program_fields SET required = false WHERE key = 'district_id'`);
    const satara = await makeCentre({ name: 'Satara Center', district: 'SAT' });
    await setBatchSize(1, satara);
    const [a, b, c, d] = [await waiting({ centre: satara }), await waiting({ centre: satara }), await waiting(), await waiting()];
    for (const x of [a, b, c, d])
      await pool.query(`UPDATE applications SET data = data - 'district_id' WHERE id = $1`, [x.applicationId]);
    expect(detailsOf(await create(idsOf([a, b]), { centre_id: satara }))).toEqual([
      { field: 'body.ids', message: 'A batch of Satara Center must have exactly 1 student (Settings → Batch size); 2 selected.' },
    ]);
    const made = await create(idsOf([a]), { centre_id: satara });
    expect(made.body.data).toMatchObject({ size: 1, students: 1, district: { name: 'Satara' } });
    /* At a Nashik centre: Nashik's district and the centre's size. */
    expect((await create(idsOf([c, d]))).body.data).toMatchObject({ size: 2, students: 2, district: { name: 'Nashik' } });
  });

  it('has its checks in one order: center, technology, district, size, name, students, documents', async () => {
    await setBatchSize(2);
    await makeBatch({ centre, by: admin, name: 'Taken' });
    const pune = await waiting({ values: { district_id: await districtId('PUN') } });
    const draft = await makeApplication('MAIN_DONE', { centre });
    const unverified = await waiting();
    await pool.query(`DELETE FROM document_checks WHERE application_id = $1 AND document_code = 'PHOTO'`, [
      unverified.applicationId,
    ]);
    const wrong = { name: 'Taken', centre_id: UNKNOWN_ID, technology: '00000000-0000-4000-8000-000000000001' };
    expect(fieldsOf(await create(idsOf([pune]), wrong))).toEqual(['body.centre_id']);
    expect(fieldsOf(await create(idsOf([pune, draft]), wrong))).toEqual(['body.centre_id']);
    expect(fieldsOf(await create(idsOf([pune, draft]), { ...wrong, centre_id: centre }))).toEqual(['body.technology']);
    expect(fieldsOf(await create(idsOf([pune, draft]), { name: 'Taken' }))).toEqual(['body.ids']);
    expect(detailsOf(await create(idsOf([unverified, draft, await waiting()]), { name: 'Taken' }))).toEqual([
      { field: 'body.ids', message: 'A batch of Nashik Center must have exactly 2 students (Settings → Batch size); 3 selected.' },
    ]);
    expect(fieldsOf(await create(idsOf([unverified, draft]), { name: 'Taken' }))).toEqual(['body.name']);
    expect(refusal(await create(idsOf([unverified, draft])))[1]).toMatch(/waiting for a batch/);
    expect(refusal(await create(idsOf([unverified, await waiting()])))[1]).toMatch(/every document/);
  });

  it('puts a student into one batch only, whatever is asked for at the same moment', async () => {
    await setBatchSize(2);
    for (let round = 0; round < 3; round++) {
      const [a, b, c] = [await waiting(), await waiting(), await waiting()] as const;
      const both = await Promise.all([create(idsOf([a, b])), create(idsOf([c, b]))]);
      expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
      const won = both.find((r) => r.status === 201)!.body.data;
      expect(won.students).toBe(2);
      expect(await applicationRow(b.student.id)).toMatchObject({ batch_id: won.id, approval_stage: 'DIVISION' });
      expect(await eventsOf(b.student.id)).toHaveLength(2);
      const left = [a, c].find((s) => !won.members.some((m: { id: string }) => m.id === s.student.id))!;
      expect(await applicationRow(left.student.id)).toMatchObject({ batch_id: null, approval_stage: 'BATCH' });
    }
    expect(await batches()).toBe(3);
  });

  it('gives a name to one batch only, whatever is asked for at the same moment', async () => {
    await setBatchSize(1);
    const [a, b] = [await waiting(), await waiting()];
    const both = await Promise.all([create(idsOf([a]), { name: 'Same' }), create(idsOf([b]), { name: 'same' })]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(fieldsOf(both.find((r) => r.status === 409)!)).toEqual(['body.name']);
    expect(await batches()).toBe(1);
  });

  it('never differs from the district of its students, also when one is edited at the same moment', async () => {
    await setBatchSize(1);
    const pune = await districtId('PUN');
    for (let round = 0; round < 4; round++) {
      const s = await waiting();
      const [made, edited] = await Promise.all([
        create(idsOf([s])),
        put(`/manage/applicants/${s.student.id}/form`, admin.token, { data: { district_id: pune } }),
      ]);
      expect(made.status).toBe(201);
      /* Batched first: the form is with the Divisional Officer and is not changed (409). */
      expect([200, 409]).toContain(edited.status);
      const p = await applicationRow(s.student.id);
      expect(p.district_id).toBe(made.body.data.district.id);
      /* Edited first: the batch is of the new district. Batched first: the district stays. */
      expect(made.body.data.district.name).toBe(edited.status === 200 ? 'Pune' : 'Nashik');
    }
  });

  it('never holds a student whose document is taken back at the same moment before it is made', async () => {
    await setBatchSize(1);
    for (let round = 0; round < 4; round++) {
      const s = await waiting();
      const [made, undone] = await Promise.all([
        create(idsOf([s])),
        post(`/manage/applicants/${s.student.id}/documents/PHOTO/verify`, admin.token, { verified: false }),
      ]);
      /* Batched first: with the Divisional Officer, the check is not taken back (409). */
      expect([200, 409]).toContain(undone.status);
      if (made.status === 201) expect(await applicationRow(s.student.id)).toMatchObject({ approval_stage: 'DIVISION' });
      else {
        expect(refusal(made)).toEqual([409, '1 student of the selected cannot be added: every document must be verified first.']);
        expect(await applicationRow(s.student.id)).toMatchObject({ approval_stage: 'BATCH', batch_id: null });
      }
    }
  });
});

describe('GET /manage/batches', () => {
  it('lists the batches, newest first, with where their students are', async () => {
    const pune = await makeCentre({ name: 'Pune Center', code: 'PC-9', district: 'PUN' });
    const older = await makeBatch({ centre, by: admin, name: 'Zeta', size: 4 });
    const newer = await makeBatch({ centre: pune, by: admin, name: 'Alpha', district: 'PUN', size: 1 });
    const o = { centre, by: admin, batch: older };
    const [, coep] = [await makeApplication('DIVISION', o), await makeApplication('DIVISION', o)];
    await setStage(coep.student.id, 'COEP');
    await makeApplication('RETURNED', o);
    await makeApplication('APPROVED', o);
    await makeApplication('DIVISION', { ...o, batch: newer });
    const res = await get('/manage/batches', viewer.token);
    expect(res.status).toBe(200);
    /* The size of a new batch is per centre now (GET /manage/settings/batch-sizes), not in the list. */
    expect(res.body.meta).toEqual({ page: 1, limit: 25, total: 2, totalPages: 1 });
    expect(res.body.data.map((b: { id: string }) => b.id)).toEqual([newer, older]);
    expect(Object.keys(res.body.data[0]).sort()).toEqual(BATCH_KEYS);
    expect(res.body.data[1]).toMatchObject({
      name: 'Zeta',
      code: 'IPP-B-0001',
      students: 4,
      size: 4,
      stages: { AUDITOR: 1, DIVISION: 1, COEP: 1, HEAD_OFFICE: 0, ADMIN: 0, APPROVED: 1 },
      rejected: 1,
      other_centre: 0,
    });
    /* A student whose form names another centre than the batch's (made so before centres had their own students). */
    expect(res.body.data[0]).toMatchObject({ students: 1, rejected: 0, other_centre: 1, district: { name: 'Pune' } });

    const found = async (q: string) =>
      ((await get(`/manage/batches?${q}`, viewer.token)).body.data as { name: string }[]).map((b) => b.name);
    expect(await found('search=alp')).toEqual(['Alpha']);
    expect(await found('search=ipp-b-0001')).toEqual(['Zeta']);
    expect(await found('search=nashik%20center')).toEqual(['Zeta']);
    expect(await found('search=pc-9')).toEqual(['Alpha']);
    expect(await found('search=pune')).toEqual(['Alpha']);
    expect(await found('search=%25')).toEqual([]);
    expect(await found('search=&page=&limit=')).toEqual(['Alpha', 'Zeta']);
    expect(await found('sortBy=name&sortOrder=ASC')).toEqual(['Alpha', 'Zeta']);
    expect(await found('sortBy=name&sortOrder=DESC')).toEqual(['Zeta', 'Alpha']);
    expect(await found('sortBy=createdAt&sortOrder=ASC')).toEqual(['Zeta', 'Alpha']);
    const paged = await get('/manage/batches?page=2&limit=1', viewer.token);
    expect(paged.body).toMatchObject({ data: [{ name: 'Zeta' }], meta: { page: 2, limit: 1, total: 2, totalPages: 2 } });
    expect((await get('/manage/batches?page=9', viewer.token)).body).toMatchObject({
      data: [],
      meta: { total: 2, totalPages: 1 },
    });
    expect(fieldsOf(await get(`/manage/batches?limit=101&sortBy=size&search=${'x'.repeat(101)}`, viewer.token))).toEqual([
      'query.limit',
      'query.search',
      'query.sortBy',
    ]);
    await pool.query(`UPDATE batches SET deleted_at = now() WHERE id = $1`, [newer]);
    expect(await found('')).toEqual(['Zeta']);
  });

  it('filters by centre, district, technology, mode, status, capacity, where the students are, rejections and days', async () => {
    const pune = await makeCentre({ name: 'Pune Center', code: 'PC-9', district: 'PUN' });
    /* 2 of 2 final approved: ready to start, complete. */
    const ready = await makeBatch({ centre, by: admin, name: 'Ready', size: 2 });
    /* 1 with the Divisional Officer, 1 rejected (back with the Auditor), 1 place free. */
    const sentBack = await makeBatch({ centre, by: admin, name: 'Waiting', size: 3 });
    const ongoing = await makeBatch({ centre: pune, by: admin, name: 'Ongoing', district: 'PUN', size: 1 });
    const ended = await makeBatch({ centre: pune, by: admin, name: 'Ended', district: 'PUN', size: 1 });
    /* No students: not started, incomplete. */
    await makeBatch({ centre, by: admin, name: 'Empty', size: 1 });
    await makeApplication('APPROVED', { centre, by: admin, batch: ready });
    await makeApplication('APPROVED', { centre, by: admin, batch: ready });
    await makeApplication('DIVISION', { centre, by: admin, batch: sentBack });
    await makeApplication('RETURNED', { centre, by: admin, batch: sentBack });
    await makeApplication('APPROVED', { centre: pune, by: admin, batch: ongoing });
    await makeApplication('APPROVED', { centre: pune, by: admin, batch: ended });
    const [t01, t02] = [await optionId('TECHNOLOGY', 'T01'), await optionId('TECHNOLOGY', 'T02')];
    await pool.query(
      `UPDATE batches SET technology_id = $2, delivery_mode = 'ONLINE', start_date = '2026-12-20', created_at = '2026-11-01T10:00:00+05:30' WHERE id = $1`,
      [ready, t01],
    );
    /* 23:30 on 10 November where the program is run (18:00 UTC): still that day. */
    await pool.query(
      `UPDATE batches SET technology_id = $2, delivery_mode = 'BLENDED', start_date = '2027-01-05', created_at = '2026-11-10T23:30:00+05:30' WHERE id = $1`,
      [sentBack, t02],
    );
    await pool.query(`UPDATE batches SET start_date = '2026-12-01', end_date = '2099-12-31', started_at = now() - interval '2 days' WHERE id = $1`, [ongoing]);
    await pool.query(`UPDATE batches SET started_at = now() - interval '3 days', ended_at = now() WHERE id = $1`, [ended]);

    const found = async (q: string, token = admin.token) => {
      const res = await get(`/manage/batches?${q}`, token);
      expect(res.status).toBe(200);
      return (res.body.data as { name: string }[]).map((b) => b.name);
    };
    expect(await found('')).toEqual(['Empty', 'Ended', 'Ongoing', 'Waiting', 'Ready']);
    expect(await found(`centre_id=${pune}`)).toEqual(['Ended', 'Ongoing']);
    expect(await found(`district_id=${await districtId('PUN')}`)).toEqual(['Ended', 'Ongoing']);
    expect(await found(`technology_id=${t01}`)).toEqual(['Ready']);
    expect(await found(`technology_id=${t02}`)).toEqual(['Waiting']);
    expect(await found('delivery_mode=ONLINE')).toEqual(['Ready']);
    expect(await found('delivery_mode=OFFLINE')).toEqual(['Empty', 'Ended', 'Ongoing']);
    expect(await found('status=READY')).toEqual(['Ready']);
    expect(await found('status=NOT_STARTED')).toEqual(['Empty', 'Waiting']);
    expect(await found('status=ONGOING')).toEqual(['Ongoing']);
    expect(await found('status=ENDED')).toEqual(['Ended']);
    expect(await found('capacity=COMPLETE')).toEqual(['Ended', 'Ongoing', 'Ready']);
    expect(await found('capacity=NOT_FULL')).toEqual(['Empty', 'Waiting']);
    /* At least one of its students there now. */
    expect(await found('place=DIVISION')).toEqual(['Waiting']);
    expect(await found('place=AUDITOR')).toEqual(['Waiting']);
    expect(await found('place=APPROVED')).toEqual(['Ended', 'Ongoing', 'Ready']);
    expect(await found('place=COEP')).toEqual([]);
    expect(await found('rejected=YES')).toEqual(['Waiting']);
    expect(await found('rejected=NO')).toEqual(['Empty', 'Ended', 'Ongoing', 'Ready']);
    /* Both days included, where the program is run. */
    expect(await found('created_from=2026-11-01&created_to=2026-11-10')).toEqual(['Waiting', 'Ready']);
    expect(await found('created_to=2026-11-09')).toEqual(['Ready']);
    expect(await found('created_from=2026-11-11')).toEqual(['Empty', 'Ended', 'Ongoing']);
    /* Its start date; a batch without one matches no range. */
    expect(await found('start_from=2026-12-01&start_to=2026-12-20')).toEqual(['Ongoing', 'Ready']);
    expect(await found('start_from=2027-01-01')).toEqual(['Waiting']);
    expect(await found('start_to=2026-12-01')).toEqual(['Ongoing']);
    /* Together, with the search and the sort. */
    expect(await found(`centre_id=${centre}&status=NOT_STARTED&rejected=NO`)).toEqual(['Empty']);
    expect(await found('capacity=COMPLETE&search=e&sortBy=name&sortOrder=ASC')).toEqual(['Ended', 'Ongoing', 'Ready']);
    /* A blank value is none. */
    expect(await found('centre_id=&status=&place=&created_from=')).toHaveLength(5);

    expect(
      fieldsOf(
        await get(
          '/manage/batches?centre_id=x&district_id=x&technology_id=x&delivery_mode=x&status=x&capacity=x&place=x&rejected=x&created_from=2026-13-01&created_to=x&start_from=x&start_to=2026-02-30',
          admin.token,
        ),
      ),
    ).toEqual([
      'query.capacity',
      'query.centre_id',
      'query.created_from',
      'query.created_to',
      'query.delivery_mode',
      'query.district_id',
      'query.place',
      'query.rejected',
      'query.start_from',
      'query.start_to',
      'query.status',
      'query.technology_id',
    ]);
    expect(fieldsOf(await get('/manage/batches?created_from=2026-11-10&created_to=2026-11-09', admin.token))).toEqual(['query.created_to']);
    expect(fieldsOf(await get('/manage/batches?start_from=2026-12-20&start_to=2026-12-01', admin.token))).toEqual(['query.start_to']);
    /* The same day for both is fine. */
    expect(await found('start_from=2026-12-20&start_to=2026-12-20')).toEqual(['Ready']);

    /* A login of other centres finds none of them, whatever it asks for. */
    const other = await makePanelUser('CENTRE', { centres: [await makeCentre({ name: 'Satara Center', code: 'SC-1' })] });
    expect(await found(`centre_id=${pune}`, other.token)).toEqual([]);
    expect(await found('status=READY', other.token)).toEqual([]);

    /*
     * A login that does not see final approval: no "Final approved" stage, the final approved are with the last officer level
     * that is on, as the list shows them; asked for Final approved, it finds them there.
     */
    const last = finalLevel(await readChain());
    const blind = await makePanelUser({ permissions: ['batches.view'] });
    expect(await found(`place=${last}`, blind.token)).toEqual(['Ended', 'Ongoing', 'Ready']);
    expect(await found('place=APPROVED', blind.token)).toEqual(['Ended', 'Ongoing', 'Ready']);
    expect(await found('place=DIVISION', blind.token)).toEqual(['Waiting']);
    /* One who sees it finds them apart. */
    expect(await found(`place=${last}`)).toEqual([]);
  });

  it('answers 404 for an unknown, malformed or deleted batch', async () => {
    const id = await makeBatch({ centre, by: admin });
    await pool.query(`UPDATE batches SET deleted_at = now() WHERE id = $1`, [id]);
    for (const x of [UNKNOWN_ID, 'abc', id])
      for (const res of [await get(`/manage/batches/${x}`, viewer.token), await change(x, { name: 'New name' })])
        expect([x, res.status, res.body.message]).toEqual([x, 404, 'Batch not found']);
  });

  it('shows members whose technology or center was switched off since, and a final one with its record', async () => {
    const batch = await makeBatch({ centre, by: admin });
    const s = await makeApplication('APPROVED', { centre, by: admin, batch, values: { technology: 'T11' } });
    await pool.query(
      `UPDATE program_options SET is_active = false, deleted_at = now() WHERE kind = 'TECHNOLOGY' AND code = 'T11'`,
    );
    await pool.query(`UPDATE centres SET is_active = false WHERE id = $1`, [centre]);
    const d = (await get(`/manage/batches/${batch}`, viewer.token)).body.data;
    expect(d.members).toHaveLength(1);
    expect(d.members[0]).toMatchObject({
      id: s.student.id,
      technology: 'Blockchain',
      centre: 'Nashik Center',
      final_verified: true,
      register_id: d.members[0].registration_id,
      approval: { stage: 'APPROVED' },
    });
    await pool.query(`UPDATE applications SET data = data - 'technology'`);
    expect((await get(`/manage/batches/${batch}`, viewer.token)).body.data.members[0].technology).toBe(null);
  });
});

describe('PATCH /manage/batches/:id', () => {
  let id: string;
  beforeEach(async () => {
    id = await makeBatch({ centre, by: admin, name: 'Pune Batch 1' });
    await pool.query('UPDATE batches SET technology_id = $2 WHERE id = $1', [id, await optionId('TECHNOLOGY', 'T01')]);
    await makeApplication('DIVISION', { centre, by: admin, batch: id });
  });

  it('changes the name, dates, mode and technology while with the Divisional Officer; the students are fixed', async () => {
    const second = await makePanelUser('CENTRE', { name: 'Second Auditor' });
    const res = await change(
      id,
      {
        name: ' Pune Batch A ',
        start_date: '2026-06-01',
        end_date: '2026-08-31',
        delivery_mode: 'ONLINE',
        technology: await optionId('TECHNOLOGY', 'T05'),
      },
      second.token,
    );
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Batch saved');
    expect(res.body.data).toMatchObject({
      id,
      code: 'IPP-B-0001',
      name: 'Pune Batch A',
      centre: { id: centre, name: 'Nashik Center' },
      start_date: '2026-06-01',
      end_date: '2026-08-31',
      delivery_mode: 'ONLINE',
      technology: { code: 'T05', name: 'IT Infrastructure & Smart Technologies' },
      students: 1,
      other_centre: 0,
      created_by: 'Program Auditor',
      updated_by: 'Second Auditor',
    });
    expect(res.body.data.members).toHaveLength(1);
    const [event] = await audits('edp.batch.update');
    expect(event).toMatchObject({
      resource: 'batch',
      resource_id: id,
      actor_id: second.id,
      details: { fields: ['name', 'start_date', 'end_date', 'delivery_mode', 'technology_id'] },
    });
    expect(res.body.data.details_locked).toBe(false);
    expect(detailsOf(await change(id, { add_ids: [UNKNOWN_ID] }))[0]).toEqual({
      field: 'body.add_ids',
      message: 'Unknown field',
    });
    for (const key of ['ids', 'size', 'code', 'district_id'])
      expect(fieldsOf(await change(id, { name: 'X1', [key]: '1' }))).toEqual([`body.${key}`]);
  });

  /* The batch's students decided as an officer would: their stage and the decision in their history. */
  const decided = async (action: 'APPROVE' | 'REJECT' | 'MOVE', from: string, to: string) => {
    await pool.query('UPDATE applications SET approval_stage = $2 WHERE batch_id = $1', [id, to === 'AUDITOR' ? null : to]);
    await pool.query(
      `INSERT INTO approval_events (application_id, action, from_stage, to_stage, reason, actor_kind)
       SELECT id, $2, $3, $4, $5, 'SYSTEM' FROM applications WHERE batch_id = $1`,
      [id, action, from, to, action === 'REJECT' ? 'Checked again.' : null],
    );
  };
  const locked = async () => (await get(`/manage/batches/${id}`, admin.token)).body.data.details_locked as boolean;

  it('is locked once an officer has approved a student of it; it can still be started', async () => {
    for (const [from, to] of [
      ['DIVISION', 'COEP'],
      ['COEP', 'HEAD_OFFICE'],
      ['HEAD_OFFICE', 'APPROVED'],
    ] as const) {
      await decided('APPROVE', from, to);
      const refused = await change(id, { name: 'Pune Batch B' });
      expect([to, refused.status, refused.body.error.code, refused.body.message]).toEqual([
        to,
        409,
        'DETAILS_LOCKED',
        DETAILS_LOCKED,
      ]);
      expect((await get(`/manage/batches/${id}`, admin.token)).body.data).toMatchObject({
        name: 'Pune Batch 1',
        details_locked: true,
      });
    }
  });

  it('is open again once sent back to the Divisional Officer or the Auditor; Head Office sending back to COEP keeps it', async () => {
    await decided('APPROVE', 'DIVISION', 'COEP');
    await decided('APPROVE', 'COEP', 'HEAD_OFFICE');
    await decided('REJECT', 'HEAD_OFFICE', 'COEP');
    expect(await locked()).toBe(true);
    await decided('REJECT', 'COEP', 'DIVISION');
    expect(await locked()).toBe(false);
    expect((await change(id, { name: 'Pune Batch B' })).status).toBe(200);
    await decided('APPROVE', 'DIVISION', 'COEP');
    expect(await locked()).toBe(true);
    await decided('REJECT', 'COEP', 'DIVISION');
    await decided('REJECT', 'DIVISION', 'AUDITOR');
    expect(await locked()).toBe(false);
  });

  it('a level switched off is no approval: moved on, or sent straight past it, the batch stays open', async () => {
    const chain = (value: object | null) =>
      value
        ? pool.query(
            `INSERT INTO settings (key, value) VALUES ('officer_chain', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
            [JSON.stringify(value)],
          )
        : pool.query("DELETE FROM settings WHERE key = 'officer_chain'");
    /* Moved on to COEP when the Divisional Officer was switched off: open, also once it is on again. */
    await decided('MOVE', 'DIVISION', 'COEP');
    expect(await locked()).toBe(false);
    await chain({ division: false, coep: true, head_office: true });
    expect(await locked()).toBe(false);
    /* COEP approves: locked; Head Office sending it back to COEP, now the first level, opens it. */
    await decided('APPROVE', 'COEP', 'HEAD_OFFICE');
    expect(await locked()).toBe(true);
    await decided('REJECT', 'HEAD_OFFICE', 'COEP');
    expect(await locked()).toBe(false);
    await chain(null);
  });

  it('moves to another of the user’s centres only without students of another centre (OTHER_CENTRE)', async () => {
    const other = await makeCentre({ name: 'Other Center' });
    const refused = await change(id, { centre_id: other });
    expect([refused.status, refused.body.error.code, refused.body.message]).toEqual([
      409,
      'OTHER_CENTRE',
      '1 student of this batch is not of that centre: a batch can be moved to another centre only without them.',
    ]);
    expect((await get(`/manage/batches/${id}`, admin.token)).body.data.centre.id).toBe(centre);
    /* A user of one centre cannot give their batch to a centre that is not theirs. */
    const empty = await makeBatch({ centre, by: admin, name: 'Empty' });
    await pool.query('UPDATE batches SET technology_id = $2 WHERE id = $1', [empty, await optionId('TECHNOLOGY', 'T01')]);
    const local = await makePanelUser({ permissions: ['batches.view', 'batches.edit'] }, { centres: [centre] });
    expect(detailsOf(await change(empty, { centre_id: other }, local.token))).toEqual([
      { field: 'body.centre_id', message: 'Centre not found' },
    ]);
    /* Without students, the Super Admin may. */
    const moved = await change(empty, { centre_id: other });
    expect([moved.status, moved.body.data.centre.id]).toEqual([200, other]);
    expect((await get(`/manage/batches/${empty}`, local.token)).status).toBe(404);
  });

  it('changes only what is given: dates can be cleared but technology cannot', async () => {
    const all = { start_date: '2026-06-01', end_date: '2026-08-31', delivery_mode: 'BLENDED', technology: await optionId('TECHNOLOGY', 'T05') };
    expect((await change(id, all)).status).toBe(200);
    const named = await change(id, { name: 'Renamed' });
    expect(named.body.data).toMatchObject({ ...all, technology: { code: 'T05' }, name: 'Renamed' });
    const mode = await change(id, { name: 'Renamed again', delivery_mode: null });
    expect(mode.body.data.delivery_mode).toBe('BLENDED');
    const noStart = await change(id, { start_date: null });
    expect(noStart.body.data).toMatchObject({ start_date: null, end_date: '2026-08-31' });
    expect(detailsOf(await change(id, { technology: null }))).toEqual([{ field: 'body.technology', message: 'Please select a technology.' }]);
    const cleared = await change(id, { end_date: null });
    expect(cleared.body.data).toMatchObject({ start_date: null, end_date: null, technology: { code: 'T05' }, delivery_mode: 'BLENDED' });
  });

  it('refuses nothing to change, and records nothing when everything stays as it is', async () => {
    for (const body of [{}, { delivery_mode: null }])
      expect(detailsOf(await change(id, body))).toEqual([{ field: 'body', message: 'Nothing to change' }]);
    const before = (await get(`/manage/batches/${id}`, admin.token)).body.data;
    const second = await makePanelUser('CENTRE');
    const same = await change(
      id,
      { name: 'Pune Batch 1', centre_id: centre.toUpperCase(), start_date: null, delivery_mode: 'OFFLINE', technology: await optionId('TECHNOLOGY', 'T01') },
      second.token,
    );
    expect(same.status).toBe(200);
    expect(same.body.data).toEqual(before);
    expect(await audits('edp.batch.update')).toEqual([]);
  });

  it('checks the dates against the ones it has', async () => {
    const late = 'End date must be after the start date';
    expect((await change(id, { start_date: '2026-06-01' })).status).toBe(200);
    for (const end_date of ['2026-06-01', '2026-05-01'])
      expect(detailsOf(await change(id, { end_date }))).toEqual([{ field: 'body.end_date', message: late }]);
    expect((await change(id, { end_date: '2026-06-30' })).status).toBe(200);
    expect(detailsOf(await change(id, { start_date: '2026-06-30' }))).toEqual([{ field: 'body.end_date', message: late }]);
    expect((await change(id, { start_date: '2026-07-01', end_date: '2026-07-31' })).status).toBe(200);
    expect((await change(id, { start_date: '2026-09-01', end_date: null })).status).toBe(200);
    expect(detailsOf(await change(id, { start_date: '2026-13-01', end_date: 'soon' }))).toEqual([
      { field: 'body.start_date', message: 'Enter a valid start date' },
      { field: 'body.end_date', message: 'Enter a valid end date' },
    ]);
  });

  it('keeps the centre but requires an active technology on every edit', async () => {
    const tech05 = await optionId('TECHNOLOGY', 'T05');
    const tech06 = await optionId('TECHNOLOGY', 'T06');
    expect((await change(id, { technology: tech05 })).status).toBe(200);
    await pool.query(`UPDATE program_options SET is_active = false WHERE kind = 'TECHNOLOGY' AND code IN ('T05', 'T06')`);
    await pool.query(`UPDATE centres SET is_active = false WHERE id = $1`, [centre]);
    const kept = await change(id, { name: 'Renamed', technology: tech05, centre_id: centre });
    expect(fieldsOf(kept)).toEqual(['body.technology']);
    expect(detailsOf(await change(id, { technology: tech06 }))).toEqual([
      { field: 'body.technology', message: 'Please select a technology.' },
    ]);
    expect((await change(id, { technology: await optionId('TECHNOLOGY', 'T01') })).status).toBe(200);
    const off = await makeCentre({ active: false });
    expect(detailsOf(await change(id, { centre_id: off }))).toEqual([
      { field: 'body.centre_id', message: 'This centre is inactive. Choose an active centre.' },
    ]);
    expect(detailsOf(await change(id, { centre_id: UNKNOWN_ID }))).toEqual([
      { field: 'body.centre_id', message: 'Centre not found' },
    ]);
    /* Once changed, the one switched off is no longer there to go back to. */
    expect(fieldsOf(await change(id, { technology: tech05 }))).toEqual(['body.technology']);
  });

  it('refuses the name of another batch; its own in another case is fine', async () => {
    await makeBatch({ centre, by: admin, name: 'Nashik Batch' });
    const res = await change(id, { name: 'NASHIK BATCH' });
    expect(refusal(res)).toEqual([409, 'A batch with this name already exists. Choose another name.']);
    expect(fieldsOf(res)).toEqual(['body.name']);
    expect((await change(id, { name: 'PUNE batch 1' })).body.data.name).toBe('PUNE batch 1');
    expect(fieldsOf(await change(id, { name: 'x' }))).toEqual(['body.name']);
    const second = await makeBatch({ centre, by: admin, name: 'Third' });
    await pool.query('UPDATE batches SET technology_id = $2 WHERE id = $1', [second, await optionId('TECHNOLOGY', 'T01')]);
    const both = await Promise.all([change(id, { name: 'Same' }), change(second, { name: 'same' })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await rows(`SELECT lower(name) AS name FROM batches WHERE lower(name) = 'same'`)).toHaveLength(1);
  });
});
