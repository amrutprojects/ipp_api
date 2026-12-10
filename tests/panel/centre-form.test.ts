import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { one } from '../../src/db/pool';
import { NEW_STUDENT_BY_CENTRE } from '../../src/modules/panel/centre-form.routes';
import { closeDatabase, resetDatabase } from '../helpers/db';
import {
  FILES,
  formValues,
  makeAccount,
  makeCentre,
  makePanelUser,
  newAadhaar,
  PASSWORD,
  request,
  type TestPanelUser,
} from '../helpers/factory';
import { get, post, put } from './helpers';

/* The centre fills a student's form (students.create), and the students' own sign-up can be closed. */
let admin: TestPanelUser;
let centre: string;
let other: string;
let auditor: TestPanelUser;
beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('ADMIN');
  centre = await makeCentre();
  other = await makeCentre();
  auditor = await makePanelUser({ permissions: ['students.view', 'students.create'] }, { centres: [centre] });
});
afterAll(closeDatabase);

const student = { first_name: 'Asha', last_name: 'Testkar', email: 'asha.centre@example.test', mobile_number: '9876500011' };

describe('a new student at the centre', () => {
  it('the account is made at the user’s only centre; the same e-mail or mobile again is 409', async () => {
    const res = await post('/manage/applicants/new', auditor.token, student);
    expect(res.status).toBe(201);
    expect(res.body.data.centre_id).toBe(centre);
    const a = await one<{ verified_at: Date | null; centre_id: string }>(`SELECT verified_at, centre_id FROM student_accounts WHERE id = $1`, [
      res.body.data.id,
    ]);
    expect(a?.verified_at).not.toBeNull();
    expect((await post('/manage/applicants/new', auditor.token, { ...student, mobile_number: '9876500012' })).status).toBe(409);
    expect((await post('/manage/applicants/new', auditor.token, { ...student, email: 'x@example.test' })).status).toBe(409);
  });

  it('Student tracking counts it under "Added at the centre", apart from those who signed up online', async () => {
    const made = (await post('/manage/applicants/new', auditor.token, student)).body.data.id;
    const online = await makeAccount();
    await one(`UPDATE student_accounts SET centre_id = $1 WHERE id = $2 RETURNING id`, [centre, online.id]);
    const summary = (await get('/manage/summary', auditor.token)).body.data;
    expect([summary.counts.CENTRE_ADDED, summary.counts.VERIFIED]).toEqual([1, 1]);
    const list = (await get('/manage/applicants?application_stage=CENTRE_ADDED', auditor.token)).body;
    expect(list.data.map((r: { id: string; stage_label: string }) => [r.id, r.stage_label])).toEqual([
      [made, 'Added at the centre – form not started'],
    ]);
    expect((await get(`/manage/applicants/${made}`, auditor.token)).body.data.account.added_at_centre).toBe(true);
    expect((await get(`/manage/applicants/${online.id}`, auditor.token)).body.data.account.added_at_centre).toBe(false);
  });

  it('migration 0023 marks the accounts the audit log says the centre made, and no other', async () => {
    const made = (await post('/manage/applicants/new', auditor.token, student)).body.data.id;
    const online = await makeAccount();
    await one(`UPDATE student_accounts SET centre_id = $1 WHERE id = $2 RETURNING id`, [centre, online.id]);
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { projectRoot } = await import('../../src/config/env');
    const { pool } = await import('../../src/db/pool');
    await pool.query(`ALTER TABLE student_accounts DROP COLUMN added_at_centre`);
    await pool.query(fs.readFileSync(path.join(projectRoot, 'src/db/migrations/0023_added_at_centre.sql'), 'utf8'));
    const marked = async (id: string) => (await one<{ c: boolean }>(`SELECT added_at_centre AS c FROM student_accounts WHERE id = $1`, [id]))!.c;
    expect([await marked(made), await marked(online.id)]).toEqual([true, false]);
  });

  it('another centre is refused; a user without students.create is 403', async () => {
    expect((await post('/manage/applicants/new', auditor.token, { ...student, centre_id: other })).status).toBe(422);
    const viewer = await makePanelUser({ permissions: ['students.view'] }, { centres: [centre] });
    expect((await post('/manage/applicants/new', viewer.token, student)).status).toBe(403);
  });

  it('the centre fills every step and submits; the centre of the form stays the account’s', async () => {
    const { id } = (await post('/manage/applicants/new', auditor.token, student)).body.data;
    const options = (await request('get', '/options')).body.data;
    const values = { ...(await formValues(other, { mobile_number: student.mobile_number })), aadhaar_number: newAadhaar() };
    const stepOf = new Map<string, number>(options.fields.map((f: { key: string; step: number }) => [f.key, f.step]));
    const part = (step: number) => Object.fromEntries(Object.entries(values).filter(([k]) => stepOf.get(k) === step));
    const one1 = await put(`/manage/applicants/${id}/draft/steps/1`, auditor.token, { complete: true, data: part(1) });
    expect([one1.status, one1.body.error]).toEqual([200, undefined]);
    const two = await put(`/manage/applicants/${id}/draft/steps/2`, auditor.token, { complete: true, data: { ...part(2), centre_id: centre } });
    expect([two.status, two.body.error]).toEqual([200, undefined]);
    const upload = request('post', `/manage/applicants/${id}/draft/documents`, auditor.token);
    for (const d of options.document_types as { code: string; kind: string }[])
      if (d.kind === 'VIDEO') upload.attach(d.code, FILES.mp4, 'clip.mp4');
      else upload.attach(d.code, FILES.pdf, `${d.code}.pdf`);
    expect((await upload).status).toBe(200);
    const done = await post(`/manage/applicants/${id}/draft/submit`, auditor.token, { declaration_accepted: true });
    expect([done.status, done.body.error]).toEqual([201, undefined]);
    const p = await one<{ status: string; centre: string }>(
      `SELECT status, data ->> 'centre_id' AS centre FROM applications WHERE account_id = $1`,
      [id],
    );
    expect(p).toEqual({ status: 'SUBMITTED', centre });
  });

  it('the Super Admin does not add a student (403)', async () => {
    const res = await post('/manage/applicants/new', admin.token, { ...student, centre_id: centre });
    expect([res.status, res.body.message]).toEqual([403, NEW_STUDENT_BY_CENTRE]);
  });

  it('a student of another centre is 404', async () => {
    const elsewhere = await makePanelUser({ permissions: ['students.view', 'students.create'] }, { centres: [other] });
    const { id } = (await post('/manage/applicants/new', elsewhere.token, { ...student, centre_id: other })).body.data;
    expect((await get(`/manage/applicants/${id}/draft`, auditor.token)).status).toBe(404);
  });
});

describe('closing the students’ own sign-up', () => {
  it('only the Super Admin closes it; the portal then refuses a sign-up', async () => {
    expect((await put('/manage/settings/registration', auditor.token, { open: false })).status).toBe(403);
    expect((await put('/manage/settings/registration', admin.token, { open: false })).body.data.open).toBe(false);
    expect((await request('get', '/options')).body.data.registration_open).toBe(false);
    const res = await request('post', '/auth/register').send({
      ...student,
      centre_id: centre,
      password: 'Student123',
      confirm_password: 'Student123',
    });
    expect([res.status, res.body.error.code]).toEqual([403, 'REGISTRATION_CLOSED']);
  });

  it('students do not log in either while it is closed: no login, no forgotten password, no session from before', async () => {
    const s = await makeAccount();
    const login = () => request('post', '/auth/login').send({ email: s.email, password: PASSWORD });
    const session = () => request('get', '/application', s.token);
    const before = (await session()).status;
    expect((await login()).status).toBe(200);
    await put('/manage/settings/registration', admin.token, { open: false });
    const refused = (res: { status: number; body: { error?: { code: string } } }) => [res.status, res.body.error?.code];
    expect(refused(await login())).toEqual([403, 'LOGIN_CLOSED']);
    expect(refused(await session())).toEqual([401, 'LOGIN_CLOSED']);
    expect(refused(await request('post', '/auth/forgot-password').send({ email: s.email }))).toEqual([403, 'LOGIN_CLOSED']);
    /* Open again: as before. */
    await put('/manage/settings/registration', admin.token, { open: true });
    expect((await login()).status).toBe(200);
    expect((await session()).status).toBe(before);
  });
});
