import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { one, pool, rows } from '../../src/db/pool';
import { middleNameOf, studentName } from '../../src/program/student-name';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { makeApplication, makeCentre, makePanelUser, request, type State, type TestPanelUser } from '../helpers/factory';
import { get, post, put } from './helpers';

/*
 * The name and the mobile number of a student's form are copied to their sign-in account when the form is saved
 * (program/account-details.ts): of a submitted form what was corrected, of a draft with a completed step and at submission.
 * Each test compares whole account rows, so a column that must not change is seen when it does.
 */
let auditor: TestPanelUser;
let centre: string;
let fieldsBefore: { key: string; required: boolean; is_active: boolean; validation: unknown }[];
beforeEach(async () => {
  await resetDatabase();
  centre = await makeCentre();
  auditor = await makePanelUser('CENTRE', { centres: [centre] });
  fieldsBefore = await rows(`SELECT key, required, is_active, validation FROM program_fields`);
});
afterEach(async () => {
  for (const f of fieldsBefore)
    await pool.query(
      `UPDATE program_fields SET required = $2, is_active = $3, validation = $4::jsonb
       WHERE key = $1 AND (required, is_active, validation) IS DISTINCT FROM ($2, $3, $4::jsonb)`,
      [f.key, f.required, f.is_active, f.validation === null ? null : JSON.stringify(f.validation)],
    );
});
afterAll(closeDatabase);

type Row = Record<string, unknown>;
const accounts = () => rows<Row>(`SELECT * FROM student_accounts ORDER BY id`);
/* What of the accounts a request changed: the new values by column; an account that is as it was is left out. */
async function changedBy(run: () => Promise<{ status: number }>, status = 200): Promise<Record<string, Row>> {
  const before = await accounts();
  expect((await run()).status).toBe(status);
  const after = await accounts();
  expect(after).toHaveLength(before.length);
  const changes: Record<string, Row> = {};
  after.forEach((row, i) => {
    const columns = Object.keys(row).filter((k) => JSON.stringify(row[k]) !== JSON.stringify(before[i]![k]));
    if (columns.length) changes[row.id as string] = Object.fromEntries(columns.map((k) => [k, row[k]]));
  });
  return changes;
}
const AT = { updated_at: expect.any(Date) };

/* Asha Suresh Patil, 9876500011, with a code and a reset link pending; and another student of the same name and number. */
async function student(state: State, values: Record<string, string> = {}): Promise<string> {
  const account = { first_name: 'Asha', last_name: 'Patil', mobile: '9876500011' };
  const s = await makeApplication(state, { centre, by: auditor, account, values: { father_name: 'Suresh Patil', ...values } });
  await makeApplication(state, { centre, by: auditor, account });
  await pool.query(
    `UPDATE student_accounts SET middle_name = 'Suresh', centre_id = $1, otp_hash = repeat('a', 64), otp_expires_at = now(), otp_sent_at = now(),
       otp_attempts = 2, otp_send_count = 3, otp_window_start = now(), reset_token_hash = CASE WHEN id = $2 THEN repeat('b', 64) END,
       reset_expires_at = now(), reset_sent_at = now(), reset_send_count = 1, reset_window_start = now(), password_changed_at = now(),
       failed_logins = 1, failed_window_start = now(), last_login_at = now()`,
    [centre, s.student.id],
  );
  return s.student.id;
}
const edit = (id: string, data: object) => () => put(`/manage/applicants/${id}/form`, auditor.token, { data });
const setField = (key: string, set: string) => pool.query(`UPDATE program_fields SET ${set} WHERE key = $1`, [key]);

describe('a submitted form is corrected', () => {
  it('the account follows the names and the mobile number; no other column and no other student changes', async () => {
    const id = await student('SUBMITTED');
    const data = { first_name: 'Usha', father_name: 'Ramesh More', last_name: 'More', mobile_number: '+91 98765-01234', current_address: '1 New Road' };
    expect(await changedBy(edit(id, data))).toEqual({
      [id]: { first_name: 'Usha', middle_name: 'Ramesh', last_name: 'More', full_name: 'Usha Ramesh More', mobile: '9876501234', ...AT },
    });
  });

  it.each<[string, Record<string, string>, Row]>([
    ['first name', { first_name: 'Usha' }, { first_name: 'Usha', full_name: 'Usha Suresh Patil' }],
    ['father name', { father_name: 'Ramesh Patil' }, { middle_name: 'Ramesh', full_name: 'Asha Ramesh Patil' }],
    ['last name', { last_name: 'More' }, { last_name: 'More', full_name: 'Asha Suresh More' }],
    ['mobile number', { mobile_number: '9876501234' }, { mobile: '9876501234' }],
  ])('only the %s', async (_what, data, columns) => {
    const id = await student('SUBMITTED');
    expect(await changedBy(edit(id, data))).toEqual({ [id]: { ...columns, ...AT } });
  });

  it('another field leaves an account that differs from its form alone', async () => {
    const id = await student('SUBMITTED', { first_name: 'Usha', father_name: 'Ramesh', last_name: 'More', mobile_number: '9876501234' });
    expect(await changedBy(edit(id, { current_address: '1 New Road', mother_name: 'Meena' }))).toEqual({});
    /* A new mobile number: the names still not. */
    expect(await changedBy(edit(id, { mobile_number: '9876509999' }))).toEqual({ [id]: { mobile: '9876509999', ...AT } });
    /* A new first name: the middle name still not (the Father Name was not corrected). */
    expect(await changedBy(edit(id, { first_name: 'Nisha' }))).toEqual({
      [id]: { first_name: 'Nisha', last_name: 'More', full_name: 'Nisha Suresh More', ...AT },
    });
  });

  it('a blank value, or one the account cannot hold, leaves the account’s own', async () => {
    const id = await student('SUBMITTED');
    for (const key of ['first_name', 'father_name', 'last_name', 'mobile_number']) await setField(key, 'required = false, validation = NULL');
    const long = 'A'.repeat(101);
    expect(await changedBy(edit(id, { first_name: long, father_name: long, last_name: long, mobile_number: '12345' }))).toEqual({});
    expect(await changedBy(edit(id, { first_name: '', father_name: ' ', last_name: '', mobile_number: '' }))).toEqual({});
    /* The Father Name is the last name alone: nothing is left for the middle name. */
    expect(await changedBy(edit(id, { father_name: 'PATIL', last_name: 'Patil' }))).toEqual({});
  });

  it('a refused correction changes nothing', async () => {
    const id = await student('SUBMITTED');
    expect(await changedBy(edit(id, { first_name: 'Usha', father_name: 'Ramesh', mobile_number: '9876501234', pin_code: 'x' }), 422)).toEqual({});
  });

  it('a switched-off field is not copied', async () => {
    const id = await student('SUBMITTED', { last_name: 'Old' });
    await setField('father_name', 'is_active = false');
    await setField('last_name', 'is_active = false');
    expect(await changedBy(edit(id, { first_name: 'Usha', father_name: 'Ramesh' }))).toEqual({
      [id]: { first_name: 'Usha', full_name: 'Usha Suresh Patil', ...AT },
    });
  });
});

describe('a form that is not submitted', () => {
  const step1 = async (id: string, complete: boolean, over: Record<string, string>) => {
    const form = (await get(`/manage/applicants/${id}/draft`, auditor.token)).body.data.form as Record<string, string>;
    const fields = (await request('get', '/options')).body.data.fields as { key: string; step: number }[];
    const data = Object.fromEntries(fields.filter((f) => f.step === 1).map((f) => [f.key, form[f.key] ?? '']));
    return () => put(`/manage/applicants/${id}/draft/steps/1`, auditor.token, { complete, data: { ...data, ...over } });
  };
  const NEW = { first_name: 'Usha', father_name: 'Ramesh More', last_name: 'More', mobile_number: '98765 01234' };
  const COPIED = { first_name: 'Usha', middle_name: 'Ramesh', last_name: 'More', full_name: 'Usha Ramesh More', mobile: '9876501234' };

  it('an unfinished or a refused step changes nothing; a completed one is copied, once', async () => {
    const id = await student('BASIC_DONE');
    expect(await changedBy(await step1(id, false, NEW))).toEqual({});
    expect(await changedBy(await step1(id, true, { ...NEW, pin_code: 'x' }), 422)).toEqual({});
    /* The refused step kept what was typed: the PIN code is corrected. */
    expect(await changedBy(await step1(id, true, { ...NEW, pin_code: '422001' }))).toEqual({ [id]: { ...COPIED, ...AT } });
    /* The same again: nothing is written, so updated_at stays. */
    expect(await changedBy(await step1(id, true, NEW))).toEqual({});
  });

  it('a completed step whose names are the account’s writes nothing', async () => {
    const id = await student('BASIC_DONE');
    expect(await changedBy(await step1(id, true, { current_address: '1 New Road' }))).toEqual({});
  });

  it('the submission copies what was saved before', async () => {
    const id = await student('MAIN_DONE', NEW);
    const application = (await one<{ id: string }>(`SELECT id FROM applications WHERE account_id = $1`, [id]))!.id;
    const send = () => post(`/manage/applicants/${id}/draft/submit`, auditor.token, { declaration_accepted: true });
    /* Refused without its documents: nothing. */
    expect(await changedBy(send, 422)).toEqual({});
    await pool.query(`UPDATE program_documents SET required = false`);
    try {
      expect(await changedBy(send, 201)).toEqual({ [id]: { ...COPIED, ...AT } });
    } finally {
      await pool.query(`UPDATE program_documents SET required = true WHERE code = ANY($1::text[])`, [required]);
    }
    expect((await one<{ status: string }>(`SELECT status FROM applications WHERE id = $1`, [application]))!.status).toBe('SUBMITTED');
  });
  let required: string[] = [];
  beforeEach(async () => {
    required = (await rows<{ code: string }>(`SELECT code FROM program_documents WHERE required`)).map((d) => d.code);
  });
});

it('the middle name kept is the one shown (middleNameOf and the SQL of studentName)', async () => {
  const pairs = [
    ['Suresh', 'Patil'],
    [' Suresh  PATIL ', 'patil'],
    ['Patil', 'Patil'],
    ['Rampatil', 'Patil'],
    ['Suresh Baburao Patil', 'Baburao Patil'],
    ['J. D\'Souza-Rao', "D'Souza-Rao"],
    ['सुरेश पाटील', 'पाटील'],
    ['', 'Patil'],
  ];
  for (const [father, last] of pairs) {
    const shown = await one<{ name: string }>(
      `SELECT ${studentName().full} AS name FROM (SELECT 'A'::text AS first_name, NULL::text AS middle_name, $2::text AS last_name) a,
       (SELECT jsonb_build_object('father_name', $1::text) AS data) p`,
      [father, last],
    );
    expect(shown!.name).toBe(['A', middleNameOf(father!, last!), last].filter(Boolean).join(' '));
  }
});
