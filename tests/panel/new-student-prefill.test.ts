import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { one, pool, rows } from '../../src/db/pool';
import { closeDatabase, resetDatabase } from '../helpers/db';
import {
  formValues,
  makeAccount,
  makeApplication,
  makeCentre,
  makePanelUser,
  newAadhaar,
  request,
  type TestPanelUser,
} from '../helpers/factory';
import { applicationRow, fieldsOf, get, post, put } from './helpers';

/*
 * A student the auditor has just added: the form to fill and the student's page start with the account's name, mobile number and
 * e-mail, Father Name with its Middle Name (program/account-details.ts). They are read from the account; nothing is stored for it.
 */
let auditor: TestPanelUser;
let centre: string;
beforeEach(async () => {
  await resetDatabase();
  centre = await makeCentre();
  auditor = await makePanelUser('CENTRE', { centres: [centre] });
});
const fatherField = (set: string) => pool.query(`UPDATE program_fields SET ${set} WHERE key = 'father_name'`);
afterEach(() => fatherField('is_active = true, required = true'));
afterAll(closeDatabase);

const NEW = {
  first_name: 'Asha',
  middle_name: 'Suresh',
  last_name: 'Patil',
  email: 'asha.new@example.test',
  mobile_number: '9876500011',
};
const { middle_name: _none, ...NO_MIDDLE } = NEW;
const SHOWN = ['first_name', 'father_name', 'last_name', 'mobile_number', 'email'];

async function add(body: object = NEW): Promise<string> {
  const res = await post('/manage/applicants/new', auditor.token, body);
  expect(res.status).toBe(201);
  return res.body.data.id;
}
type Values = Record<string, string>;
const pick = (form: Values) => SHOWN.map((k) => form[k]);
/* The form to fill (/manage/students/:id/fill). */
const fill = async (id: string) => pick((await get(`/manage/applicants/${id}/draft`, auditor.token)).body.data.form);
const pageData = async (id: string) => (await get(`/manage/applicants/${id}`, auditor.token)).body.data;
/* The student's page: the lines it shows (view_fields); undefined = no such line. */
async function page(id: string) {
  const data = await pageData(id);
  const lines = new Map<string, string>(data.view_fields.map((f: { key: string; text: string }) => [f.key, f.text]));
  /* The form itself says the same. */
  for (const [key, text] of lines) if (SHOWN.includes(key)) expect(data.form[key]).toBe(text);
  return SHOWN.map((k) => lines.get(k));
}
const save = (id: string, data: Values, complete = false) =>
  put(`/manage/applicants/${id}/draft/steps/1`, auditor.token, { complete, data });
/* Every value of step 1, right. */
async function step1(over: Values = {}): Promise<Values> {
  const step = await rows<{ key: string }>(`SELECT key FROM program_fields WHERE step = 1`);
  const values: Values = { ...(await formValues(centre, { ...NO_MIDDLE, ...over })), aadhaar_number: newAadhaar() };
  return Object.fromEntries(Object.entries(values).filter(([k]) => step.some((f) => f.key === k)));
}

describe('before step 1 is saved', () => {
  it('Middle Name given: both pages show every detail, Father Name too', async () => {
    const id = await add();
    const all = ['Asha', 'Suresh', 'Patil', '9876500011', 'asha.new@example.test'];
    expect([await fill(id), await page(id)]).toEqual([all, all]);
  });

  it('no Middle Name: Father Name is empty', async () => {
    const id = await add(NO_MIDDLE);
    const all = ['Asha', '', 'Patil', '9876500011', 'asha.new@example.test'];
    expect([await fill(id), await page(id)]).toEqual([all, all]);
  });

  it('Father Name switched off: not filled in and not on the page', async () => {
    await fatherField('is_active = false');
    const id = await add();
    expect((await fill(id))[1]).toBe('');
    expect(await page(id)).toEqual(['Asha', undefined, 'Patil', '9876500011', 'asha.new@example.test']);
  });

  it('a value in the form wins over the account’s', async () => {
    const id = await add();
    const typed = { first_name: 'Usha', father_name: 'Ramesh', last_name: 'More', mobile_number: '9876501234' };
    expect((await save(id, typed)).status).toBe(200);
    const all = ['Usha', 'Ramesh', 'More', '9876501234', 'asha.new@example.test'];
    expect([await fill(id), await page(id)]).toEqual([all, all]);
  });

  it('a Father Name that was emptied stays empty', async () => {
    const id = await add();
    await save(id, { father_name: '' });
    expect([(await fill(id))[1], (await page(id))[1]]).toEqual(['', '']);
  });

  it('opening the pages writes nothing: the form is still not started', async () => {
    const id = await add();
    /* A student who signed up online and never opened the form: the page makes none. */
    const online = await makeAccount({ first_name: 'Vijay', last_name: 'Rao' });
    await pool.query(`UPDATE student_accounts SET centre_id = $1, middle_name = 'Anil' WHERE id = $2`, [centre, online.id]);
    const stored = () =>
      Promise.all(['student_accounts', 'applications', 'audit_logs'].map((t) => rows(`SELECT * FROM ${t} ORDER BY id`)));
    const before = await stored();
    await fill(id);
    await page(id);
    expect((await page(online.id)).slice(0, 3)).toEqual(['Vijay', 'Anil', 'Rao']);
    expect(await stored()).toEqual(before);
    expect((await applicationRow(id)).data).toEqual({ centre_id: centre });
    const list = (await get('/manage/applicants?application_stage=CENTRE_ADDED', auditor.token)).body.data;
    expect(list.map((r: { id: string }) => r.id)).toEqual([id]);
    expect((await pageData(id)).steps.basic_completed_at).toBeNull();
  });

  it('the student’s own form starts the same', async () => {
    const s = await makeAccount({ first_name: 'Vijay', last_name: 'Rao' });
    await pool.query(`UPDATE student_accounts SET middle_name = 'Anil' WHERE id = $1`, [s.id]);
    const form = (await request('get', '/application', s.token)).body.data.form;
    expect(pick(form)).toEqual(['Vijay', 'Anil', 'Rao', s.mobile, s.email]);
  });
});

describe('from step 1 on, the form is what was saved', () => {
  it('Father Name changed and step 1 saved: both pages show the new one', async () => {
    const id = await add();
    expect((await save(id, await step1({ father_name: 'Ramesh Patil' }), true)).status).toBe(200);
    expect([(await fill(id))[1], (await page(id))[1]]).toEqual(['Ramesh Patil', 'Ramesh Patil']);
    expect(await one(`SELECT middle_name FROM student_accounts WHERE id = $1`, [id])).toEqual({ middle_name: 'Ramesh' });
  });

  it('an optional Father Name left empty stays empty', async () => {
    await fatherField('required = false');
    const id = await add();
    expect((await save(id, await step1({ father_name: '' }), true)).status).toBe(200);
    expect([(await fill(id))[1], (await page(id))[1]]).toEqual(['', '']);
  });

  it('a field switched on after step 1 was completed is not filled in: the submission would not have it', async () => {
    await fatherField('is_active = false');
    const id = await add();
    expect((await save(id, await step1(), true)).status).toBe(200);
    await fatherField('is_active = true');
    expect([(await fill(id))[1], (await page(id))[1]]).toEqual(['', '']);
  });

  it('a submission takes no Father Name that was never saved', async () => {
    const id = await add();
    const res = await post(`/manage/applicants/${id}/draft/submit`, auditor.token, { declaration_accepted: true });
    expect(res.status).toBe(422);
    expect(fieldsOf(res)).toContain('body.father_name');
  });
});

describe('a submitted form', () => {
  it('is shown as stored, so a correction to the account’s own value is still a change', async () => {
    await fatherField('required = false');
    const account = { first_name: 'Asha', last_name: 'Patil', mobile: '9876500011' };
    const { student } = await makeApplication('SUBMITTED', { centre, by: auditor, account, values: { father_name: '' } });
    await pool.query(`UPDATE student_accounts SET middle_name = 'Suresh', centre_id = $1 WHERE id = $2`, [centre, student.id]);
    expect((await page(student.id))[1]).toBe('');
    const res = await put(`/manage/applicants/${student.id}/form`, auditor.token, { data: { father_name: 'Suresh' } });
    expect(res.status).toBe(200);
    expect(res.body.data.edits[0].changes).toEqual([{ key: 'father_name', label: 'Father Name', from: '', to: 'Suresh' }]);
    expect((await applicationRow(student.id)).data.father_name).toBe('Suresh');
  });
});
