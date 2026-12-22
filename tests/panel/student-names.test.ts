import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../../src/config/env';
import { one, pool } from '../../src/db/pool';
import { batchPdfModel } from '../../src/modules/panel/batch-export.service';
import { closeDatabase, resetDatabase } from '../helpers/db';
import {
  districtId,
  makeAccount,
  makeApplication,
  makeBatch,
  makeCentre,
  makePanelUser,
  optionId,
  type State,
  type TestPanelUser,
} from '../helpers/factory';
import { bytes, get, post, put, setBatchSize, unzip } from './helpers';

/*
 * A student's name wherever it is shown (program/student-name.ts): the form's First Name, Father Name and Last Name; a part
 * the form does not have is the sign-in account's. Showing a name never changes the account.
 */
let auditor: TestPanelUser;
let centre: string;
beforeEach(async () => {
  await resetDatabase();
  centre = await makeCentre({ name: 'Nashik Center' });
  auditor = await makePanelUser('CENTRE', { centres: [centre] });
});
afterAll(closeDatabase);

interface Row {
  id: string;
  name: string;
}
const listed = async (query = '') => (await get(`/manage/applicants${query}`, auditor.token)).body.data as Row[];
const namesOf = async (query = '') => (await listed(query)).map((r) => r.name);
const nameOf = async (id: string) => (await listed()).find((r) => r.id === id)?.name;
const pageName = async (id: string) => (await get(`/manage/applicants/${id}`, auditor.token)).body.data.account.name as string;
const account = (id: string) => one(`SELECT * FROM student_accounts WHERE id = $1`, [id]);

/* A student of the centre: the account's name, and the form's. */
type Parts = { first: string; middle?: string; last: string };
async function student(state: State, own: Parts, form: Record<string, string>, batch?: string) {
  const s = await makeApplication(state, {
    centre,
    by: auditor,
    batch,
    account: { first_name: own.first, last_name: own.last },
    values: { father_name: '', ...form },
  });
  await pool.query(`UPDATE student_accounts SET centre_id = $2, middle_name = $3 WHERE id = $1`, [s.student.id, centre, own.middle ?? null]);
  return s.student.id;
}
const NEW = { first: 'Asha', middle: 'Suresh', last: 'Patil' };

describe('the name after the form is changed', () => {
  /* The three parts, one at a time, then together. */
  const CHANGES: [string, Record<string, string>, string][] = [
    ['first name', { first_name: 'Usha' }, 'Usha Suresh Patil'],
    ['father name', { father_name: 'Ramesh' }, 'Asha Ramesh Patil'],
    ['last name', { last_name: 'More' }, 'Asha Suresh More'],
    ['all three', { first_name: 'Usha', father_name: 'Ramesh', last_name: 'More' }, 'Usha Ramesh More'],
  ];

  it.each(CHANGES)('not submitted yet, continued by the centre: %s', async (_what, data, name) => {
    const made = await post('/manage/applicants/new', auditor.token, {
      first_name: NEW.first,
      middle_name: NEW.middle,
      last_name: NEW.last,
      email: 'asha@example.test',
      mobile_number: '9876500011',
    });
    const id = made.body.data.id as string;
    expect(await nameOf(id)).toBe('Asha Suresh Patil');
    const before = await account(id);
    expect((await put(`/manage/applicants/${id}/draft/steps/1`, auditor.token, { complete: false, data })).status).toBe(200);
    expect([await nameOf(id), await pageName(id)]).toEqual([name, name]);
    /* An unfinished step is not copied to the account (tests/panel/account-details.test.ts). */
    expect(await account(id)).toEqual(before);
  });

  it.each(CHANGES)('submitted, corrected by the Auditor: %s', async (_what, data, name) => {
    const id = await student('SUBMITTED', NEW, { first_name: 'Asha', last_name: 'Patil' });
    expect(await nameOf(id)).toBe('Asha Suresh Patil');
    const res = await put(`/manage/applicants/${id}/form`, auditor.token, { data });
    expect([res.status, res.body.data.account.name]).toEqual([200, name]);
    expect([await nameOf(id), await pageName(id)]).toEqual([name, name]);
  });

  it('changed before the form was submitted: the submitted form is listed by the new name too', async () => {
    const id = await student('SUBMITTED', NEW, { first_name: 'Usha', father_name: 'Ramesh', last_name: 'More' });
    expect(await nameOf(id)).toBe('Usha Ramesh More');
  });
});

describe('the parts of the name', () => {
  it.each<[string, Parts, Record<string, string>, string]>([
    ['the form has none: the account’s', NEW, { first_name: '', last_name: '' }, 'Asha Suresh Patil'],
    ['only spaces count as none', NEW, { first_name: ' ', father_name: ' \t ', last_name: '\u00a0' }, 'Asha Suresh Patil'],
    ['spaces around a part are not shown', NEW, { first_name: ' Usha ', father_name: ' Ramesh ', last_name: ' More ' }, 'Usha Ramesh More'],
    ['no father name and no middle name', { first: 'Asha', last: 'Patil' }, {}, 'Asha Patil'],
    ['the father name ends with the last name', NEW, { father_name: 'Ramesh Patil' }, 'Asha Ramesh Patil'],
    ['… in other letters, after two spaces', NEW, { father_name: 'Ramesh  PATIL' }, 'Asha Ramesh Patil'],
    ['… after the last name is changed', NEW, { father_name: 'Ramesh More', last_name: 'More' }, 'Asha Ramesh More'],
    ['the father name is the last name alone: the account’s middle name', NEW, { father_name: 'Patil' }, 'Asha Suresh Patil'],
    ['another last name is kept', NEW, { father_name: 'Ramesh Jadhav' }, 'Asha Ramesh Jadhav Patil'],
    ['only the end of a word is not the last name', NEW, { father_name: 'Rampatil' }, 'Asha Rampatil Patil'],
    ['signs of a search pattern are letters', { first: 'Asha', last: "D'Souza-Rao" }, { father_name: "J. D'Souza-Rao" }, "Asha J. D'Souza-Rao"],
    ['Marathi', { first: 'आशा', last: 'पाटील' }, { father_name: 'सुरेश पाटील' }, 'आशा सुरेश पाटील'],
  ])('%s', async (_what, own, form, name) => {
    const id = await student('SUBMITTED', own, form);
    expect([await nameOf(id), await pageName(id)]).toEqual([name, name]);
  });

  it('an account without a form keeps its own name', async () => {
    const a = await makeAccount({ first_name: 'Vijay', last_name: 'More' });
    await pool.query(`UPDATE student_accounts SET middle_name = 'Anil', centre_id = $2 WHERE id = $1`, [a.id, centre]);
    expect([await nameOf(a.id), await pageName(a.id)]).toEqual(['Vijay Anil More', 'Vijay Anil More']);
  });
});

describe('search and order', () => {
  it('finds a student by the name shown, with or without the middle part, and not by the old one', async () => {
    const id = await student('BASIC_DONE', NEW, { first_name: 'Usha', father_name: 'Ramesh More', last_name: 'More' });
    await student('SUBMITTED', { first: 'Vijay', last: 'Jadhav' }, {});
    for (const what of ['search', 'name']) {
      const found = async (text: string) => (await listed(`?${what}=${encodeURIComponent(text)}`)).map((r) => r.id);
      for (const text of ['usha', 'RAMESH', 'more', 'usha ramesh more', 'usha more']) expect(await found(text), `${what} ${text}`).toEqual([id]);
      for (const text of ['asha s', 'suresh', 'patil']) expect(await found(text), `${what} ${text}`).toEqual([]);
    }
  });

  it('orders by the name shown, over the pages too', async () => {
    await student('BASIC_DONE', { first: 'Zara', last: 'Last' }, { first_name: 'Asha', father_name: 'Suresh' });
    await student('SUBMITTED', { first: 'Asha', last: 'Last' }, { first_name: 'Zara' });
    await student('SUBMITTED', { first: 'Asha', last: 'Last' }, { father_name: 'Mohan' });
    const inOrder = ['Asha Mohan Last', 'Asha Suresh Last', 'Zara Last'];
    expect(await namesOf('?sortBy=name&sortOrder=ASC')).toEqual(inOrder);
    expect(await namesOf('?sortBy=name&sortOrder=DESC')).toEqual([...inOrder].reverse());
    const pages = [1, 2, 3].map((page) => namesOf(`?sortBy=name&sortOrder=ASC&limit=1&page=${page}`));
    expect((await Promise.all(pages)).flat()).toEqual(inOrder);
  });
});

/* Every other place, for a student whose form and account have different names. */
describe('the same name everywhere', () => {
  const FORM = { first_name: 'Usha', father_name: 'Ramesh', last_name: 'More' };
  const NAME = 'Usha Ramesh More';
  const text = async (path: string, token: string) =>
    (await unzip((await bytes(path, token)).body as Buffer)).map((p) => p.content.toString('utf8')).join('\n');

  it('batches: the students in order, the exports and the record of a removal', async () => {
    const batch = await makeBatch({ centre, by: auditor, size: 2 });
    const id = await student('RETURNED', NEW, FORM, batch);
    await student('DIVISION', { first: 'Zara', last: 'Last' }, { first_name: 'Asha' }, batch);
    const page = await get(`/manage/batches/${batch}`, auditor.token);
    expect(page.body.data.members.map((s: Row) => s.name)).toEqual(['Asha Last', NAME]);

    expect(await text(`/manage/batches/${batch}/export.xlsx`, auditor.token)).toContain('Usha');
    const model = await batchPdfModel(batch, 'APPROVED');
    expect(model.records.map((r) => r.heading)).toEqual(['Asha Last', NAME]);

    const application = (await one<{ id: string }>(`SELECT id FROM applications WHERE account_id = $1`, [id]))!.id;
    await pool.query(
      `INSERT INTO batch_removals (batch_id, application_id, action, reason, panel_user_id, actor_name)
       VALUES ($1, $2, 'REMOVE', 'Left the course', $3, 'Test')`,
      [batch, application, auditor.id],
    );
    await put('/manage/settings/batch-removals', (await makePanelUser('ADMIN')).token, { visible: true });
    const removals = await get('/manage/batch-removals?search=usha%20ramesh', auditor.token);
    expect(removals.body.data.map((r: { student: Row }) => r.student.name)).toEqual([NAME]);
    expect((await get('/manage/batch-removals?search=suresh', auditor.token)).body.data).toEqual([]);
  });

  it('a student who cannot be put into a batch is named so', async () => {
    await setBatchSize(1);
    const id = await student('SUBMITTED', NEW, FORM);
    const res = await post('/manage/batches', auditor.token, {
      ids: [id],
      name: 'New batch',
      centre_id: centre,
      start_date: '2027-01-04',
      end_date: '2027-04-04',
      delivery_mode: 'OFFLINE',
      technology: await optionId('TECHNOLOGY', 'T01'),
    });
    expect(res.body.error?.students).toEqual([expect.objectContaining({ name: NAME, reason: 'Not approved by the Auditor' })]);
  });

  it('the Excel export of the students', async () => {
    await student('SUBMITTED', NEW, FORM);
    const all = await text('/manage/applicants/export.xlsx', auditor.token);
    expect(all).toContain(NAME);
    expect(all).not.toContain('Suresh');
  });

  it('the officers: list, search, order, page and Excel', async () => {
    const officer = await makePanelUser({ permissions: ['officer.view', 'officer.division'] });
    await pool.query(`INSERT INTO panel_user_districts (user_id, district_id) VALUES ($1, $2)`, [officer.id, await districtId()]);
    const batch = await makeBatch({ centre, by: auditor, size: 2 });
    const id = await student('DIVISION', NEW, FORM, batch);
    await student('DIVISION', { first: 'Zara', last: 'Last' }, { first_name: 'Asha' }, batch);
    const names = async (query: string) =>
      (await get(`/manage/officer/applications?view=ALL&${query}`, officer.token)).body.data.map((r: Row) => r.name);
    expect(await names('sortBy=name&sortOrder=asc')).toEqual(['Asha Last', NAME]);
    expect(await names('search=usha%20ramesh')).toEqual([NAME]);
    expect(await names('search=suresh')).toEqual([]);
    const application = (await one<{ id: string }>(`SELECT id FROM applications WHERE account_id = $1`, [id]))!.id;
    const page = await get(`/manage/officer/applications/${application}`, officer.token);
    expect(JSON.stringify(page.body.data)).toContain(NAME);
    expect(JSON.stringify(page.body.data)).not.toContain('Suresh');
    expect(await text('/manage/officer/applications/export.xlsx?view=ALL', officer.token)).toContain(NAME);
  });

  it('Approval dates', async () => {
    const flags = env as { APPROVAL_DATE_EDIT: boolean };
    const was = flags.APPROVAL_DATE_EDIT;
    flags.APPROVAL_DATE_EDIT = true;
    try {
      const superAdmin = await makePanelUser('ADMIN');
      const batch = await makeBatch({ centre, by: auditor });
      await student('DIVISION', NEW, FORM, batch);
      const res = await post('/manage/officer/approval-dates/preview', superAdmin.token, { batchId: batch, level: 'DIVISION', at: '2026-12-01T10:00' });
      expect(res.body.data.blockers.map((b: Row) => b.name)).toContain(NAME);
    } finally {
      flags.APPROVAL_DATE_EDIT = was;
    }
  });
});
