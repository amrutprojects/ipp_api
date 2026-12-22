import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { one, pool, rows } from '../../src/db/pool';
import { today } from '../../src/lib/dates';
import { SHEET_MAX_ROWS, xlsxBook, type SheetRow } from '../../src/lib/xlsx';
import { closeDatabase, resetDatabase } from '../helpers/db';
import {
  makeAccount,
  makeApplication,
  makeBatch,
  makeCentre,
  makePanelUser,
  optionId,
  type TestApplication,
  type TestPanelUser,
  type TestStudent,
} from '../helpers/factory';
import { bytes, get, post, unzip } from './helpers';

/*
 * GET /manage/applicants/export.xlsx: the student list over all its pages as a workbook of four sheets (Applicants,
 * Documents, Verification History, Follow-ups), with the list's own search, filters and order.
 */

let admin: TestPanelUser;
let viewer: TestPanelUser;
let centre: string;
beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('CENTRE', { name: 'Program Auditor' });
  viewer = await makePanelUser('VIEWER', { name: 'Read Only' });
  centre = await makeCentre({ name: 'Nashik Center', code: 'NC-1' });
});
afterAll(closeDatabase);

const PATH = '/manage/applicants/export.xlsx';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const SHEETS = ['Applicants', 'Documents', 'Verification History', 'Follow-ups'];

/* ------------------------------------------------------------------------------------------------------ the workbook */

const unescapeXml = (v: string) =>
  v.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
const columnIndex = (name: string) => [...name].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;

interface Book {
  /* Every part's text, joined (to look for what must never be in the file). */
  xml: string;
  /* Every cell's text of every sheet, one a line. */
  cells: string;
  names: string[];
  /* Each sheet's rows, by its heading. */
  sheet: (name: string) => Record<string, string>[];
  header: (name: string) => string[];
}

/* Reads the workbook as Excel would: its sheets in order, every cell of each. */
async function read(file: Buffer): Promise<Book> {
  const parts = await unzip(file);
  const part = (name: string) => parts.find((p) => p.name === name)!.content.toString('utf8');
  expect(parts.map((p) => p.name).sort()).toEqual(
    [
      '[Content_Types].xml',
      '_rels/.rels',
      'xl/_rels/workbook.xml.rels',
      'xl/styles.xml',
      'xl/workbook.xml',
      ...SHEETS.map((_, i) => `xl/worksheets/sheet${i + 1}.xml`),
    ].sort(),
  );
  const names = [...part('xl/workbook.xml').matchAll(/<sheet name="([^"]+)" sheetId="\d+" r:id="rId\d+"\/>/g)].map((m) =>
    unescapeXml(m[1]!),
  );
  const tables = new Map<string, string[][]>();
  names.forEach((name, i) => {
    const xml = part(`xl/worksheets/sheet${i + 1}.xml`);
    /* Every cell is text: never a number or a formula. */
    expect(xml).not.toMatch(/<f[ >]|<v>/);
    const table: string[][] = [];
    for (const [, r, body] of xml.matchAll(/<row r="(\d+)">([\s\S]*?)<\/row>/g)) {
      const row: string[] = [];
      for (const [, col, type, text] of body!.matchAll(
        /<c r="([A-Z]+)\d+" t="(\w+)"[^>]*><is><t xml:space="preserve">([\s\S]*?)<\/t><\/is><\/c>/g,
      )) {
        expect(type).toBe('inlineStr');
        row[columnIndex(col!)] = unescapeXml(text!);
      }
      table[Number(r) - 1] = Array.from(row, (v) => v ?? '');
    }
    tables.set(name, table);
  });
  const header = (name: string) => tables.get(name)![0]!;
  const sheet = (name: string) => {
    const [head, ...body] = tables.get(name)!;
    return body.map((r) => Object.fromEntries(head!.map((h, i) => [h, r[i] ?? ''])));
  };
  const cells = [...tables.values()].flatMap((t) => t.flat()).join('\n');
  return { xml: parts.map((p) => p.content.toString('utf8')).join('\n'), cells, names, sheet, header };
}

const download = (query = '', token = admin.token) => bytes(`${PATH}${query ? `?${query}` : ''}`, token);
async function exported(query = '', token = admin.token): Promise<Book> {
  const res = await download(query, token);
  expect(res.status).toBe(200);
  return read(res.body as Buffer);
}

/* The students the list shows over all its pages, in its order, by e-mail (5 a page: several pages). */
async function listed(query = '', token = admin.token): Promise<string[]> {
  const ids: string[] = [];
  for (let page = 1; ; page++) {
    const res = await get(`/manage/applicants?${query}${query ? '&' : ''}page=${page}&limit=5`, token);
    expect(res.status).toBe(200);
    ids.push(...(res.body.data as { email: string }[]).map((r) => r.email));
    if (page >= res.body.meta.totalPages) return ids;
  }
}

/* ----------------------------------------------------------------------------------------------------------- the data */

interface World {
  otp: TestStudent;
  draft: TestApplication;
  basic: TestApplication;
  submitted: TestApplication;
  verifiedDocs: TestApplication;
  waiting: TestApplication;
  division: TestApplication;
  returned: TestApplication;
  approved: TestApplication;
  batch: string;
}

/* A student at every stage: account only (OTP not verified), each step of the form, each place of the approval. */
async function world(): Promise<World> {
  const batch = await makeBatch({ centre, by: admin, name: 'Nashik Batch 1', size: 30 });
  const by = admin;
  const otp = await makeAccount({ verified: false, first_name: 'Otp', last_name: 'Pending' });
  const draft = await makeApplication('DRAFT', { centre, account: { first_name: 'Draft', last_name: 'Student' } });
  const basic = await makeApplication('BASIC_DONE', { centre, account: { first_name: 'Basic', last_name: 'Done' } });
  const submitted = await makeApplication('SUBMITTED', { centre, account: { first_name: 'आशा', last_name: 'पाटील' } });
  const verifiedDocs = await makeApplication('VERIFIED_DOCS', { centre, by, account: { first_name: 'Verified', last_name: 'Docs' } });
  const waiting = await makeApplication('BATCH', { centre, by, account: { first_name: 'Waiting', last_name: 'Batch' } });
  const division = await makeApplication('DIVISION', { centre, by, batch, account: { first_name: 'With', last_name: 'Division' } });
  const returned = await makeApplication('RETURNED', { centre, by, batch, account: { first_name: 'Sent', last_name: 'Back' } });
  const approved = await makeApplication('APPROVED', { centre, by, batch, account: { first_name: 'Final', last_name: 'Approved' } });
  /* The final approval, as Sarthi reports it. */
  await pool.query(
    `INSERT INTO approval_events (application_id, action, from_stage, to_stage, actor_kind, actor_name, actor_role, created_at)
     VALUES ($1, 'APPROVE', 'ADMIN', 'APPROVED', 'OFFICER', 'Super Officer', 'Super Admin', now() + interval '1 minute')`,
    [approved.applicationId],
  );
  return { otp, draft, basic, submitted, verifiedDocs, waiting, division, returned, approved, batch };
}

/* A student's row of Applicants by e-mail, and the students of Applicants by e-mail: the sheet has no id column. */
const row = (book: Book, s: { email: string }) => book.sheet('Applicants').find((r) => r.Email === s.email)!;
const emails = (book: Book) => book.sheet('Applicants').map((r) => r.Email);
/* The other sheets name the student (Applicant Name). */
/* As shown (program/student-name.ts): the test forms have the Father Name "Ramesh Testkar"; an account without a form has none. */
const nameOf = (s: { first_name: string; last_name: string }) => `${s.first_name} Ramesh Testkar ${s.last_name}`;
const accountName = (s: { first_name: string; last_name: string }) => `${s.first_name} ${s.last_name}`;

/* ------------------------------------------------------------------------------------------------------------- tests */

describe('Export to Excel of the student list (GET /manage/applicants/export.xlsx)', () => {
  it('downloads IPP_All_Applicants_<today>.xlsx with the four sheets, every student of the list once', async () => {
    const w = await world();
    const res = await download();
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe(XLSX);
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="IPP_All_Applicants_${today()}.xlsx"; filename*=UTF-8''IPP_All_Applicants_${today()}.xlsx`,
    );
    expect(res.headers['cache-control']).toBe('private, no-store');
    const book = await read(res.body as Buffer);
    expect(book.names).toEqual(SHEETS);
    const applicants = book.sheet('Applicants');
    const ids = emails(book);
    expect(ids).toEqual(await listed());
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(9);
    expect(applicants.map((r) => r['Sr. No.'])).toEqual(ids.map((_, i) => String(i + 1)));
    expect(ids).toContain(w.otp.email);
    expect(book.header('Applicants').slice(0, 3)).toEqual(['Sr. No.', 'Registration ID', 'First Name']);
    /* Neither the account's id nor the registration number is exported, as a column or as a value. */
    for (const name of SHEETS) {
      expect(book.header(name)).not.toContain('Applicant ID');
      expect(book.header(name)).not.toContain('Registration Number');
    }
    const values = book.cells.split('\n');
    const numbers = await rows<{ registration_number: string }>(`SELECT registration_number FROM applications WHERE registration_number IS NOT NULL`);
    expect(numbers.length).toBeGreaterThan(0);
    for (const { registration_number } of numbers) expect(values).not.toContain(registration_number);
    for (const s of [w.otp, w.submitted.student, w.approved.student]) expect(book.cells).not.toContain(s.id);
  });

  it('takes every page, in the order of the list: newest first unless sorted otherwise', async () => {
    const made: TestStudent[] = [];
    for (let i = 0; i < 12; i++) made.push(await makeAccount({ first_name: `Page${String(i).padStart(2, '0')}` }));
    /* Created one after the other: the newest first is the reverse. */
    await pool.query(`UPDATE student_accounts SET created_at = now() - (interval '1 hour' * $2) WHERE id = $1`, [made[0]!.id, 1]);
    const ids = emails(await exported());
    expect(ids).toHaveLength(12);
    expect(ids).toEqual(await listed());
    expect(ids.at(-1)).toBe(made[0]!.email);
  });

  it('has the same search, filters and order as the list', async () => {
    const w = await world();
    await pool.query(`UPDATE student_accounts SET created_at = '2026-01-10T06:00:00Z' WHERE id = $1`, [w.draft.student.id]);
    await post(`/manage/applicants/${w.submitted.student.id}/follow-ups`, admin.token, { status: 'CALLED' });
    const nashik = (await one<{ id: string }>(`SELECT id FROM districts WHERE code = 'NAS'`))!.id;
    const technology = await optionId('TECHNOLOGY', 'T01');
    const caste = await optionId('CASTE', 'SAR01');
    await pool.query(`UPDATE applications SET data = jsonb_set(data, '{gender}', '"Male"') WHERE account_id = $1`, [w.waiting.student.id]);
    for (const query of [
      '',
      `search=${encodeURIComponent('Division')}`,
      `search=${encodeURIComponent(w.approved.student.email)}`,
      'name=Sent',
      `mobile=${w.waiting.student.mobile.slice(-4)}`,
      `district_id=${nashik}`,
      `caste_id=${caste}`,
      `technology_id=${technology}`,
      `gender_id=${await optionId('GENDER', 'Male')}`,
      `gender_id=${await optionId('GENDER', 'Female')}`,
      `centre_id=${centre}`,
      'application_stage=VERIFIED',
      'application_stage=BASIC_DONE',
      'application_stage=AUDITOR',
      'application_stage=RETURNED',
      'application_stage=BATCH',
      'application_stage=APPROVED',
      'stage=SUBMITTED',
      'documents=VERIFIED',
      'documents=NOT_VERIFIED',
      'final=VERIFIED',
      'final=NOT_VERIFIED',
      'created_from=2026-01-01&created_to=2026-01-31',
      `created_from=${today()}`,
      'follow_up=CALLED',
      'follow_up=NONE',
      'sortBy=name&sortOrder=ASC',
      'sortBy=name&sortOrder=DESC',
      'sortBy=createdAt&sortOrder=ASC',
      'stage=SUBMITTED&sortBy=name&sortOrder=ASC&documents=VERIFIED',
    ]) {
      const ids = emails(await exported(query));
      expect(ids, query).toEqual(await listed(query));
    }
    expect(emails(await exported('name=Sent'))).toEqual([w.returned.student.email]);
    /* page and limit do not narrow the export. */
    expect((await exported('page=2&limit=1')).sheet('Applicants')).toHaveLength(9);
  });

  it('refuses what the list refuses (422), and needs a panel login', async () => {
    for (const query of ['follow_up=x-y', 'sortBy=nope', 'created_from=2026-02-01&created_to=2026-01-01', 'district_id=x'])
      expect((await download(query)).status, query).toBe(422);
    expect((await get(PATH)).status).toBe(401);
    const student = await makeAccount();
    expect((await get(PATH, student.token)).status).toBe(401);
    expect((await download('', viewer.token)).status).toBe(200);
  });

  it('tells how far each form got and where its approval is, with the dates', async () => {
    const w = await world();
    const book = await exported();
    const at = (s: { email: string }) => row(book, s);
    expect(at(w.otp)).toMatchObject({
      'First Name': 'Otp',
      'Last Name': 'Pending',
      'Registration ID': '-',
      'OTP Verification Status': 'Not verified',
      'OTP Verified Date': '-',
      'Step 1 Completion Status': 'Not completed',
      'Form Submission Status': 'Not submitted',
      'Current Application Stage': 'Form not started',
      'Current Verification Stage': '-',
      'Final Verification Status': 'Not verified',
      'Documents Uploaded': '0',
      'Follow-up Status': '-',
      'Total Follow-ups': '0',
    });
    /* No form yet: the name and mobile number of the account. */
    expect(at(w.otp)['Mobile Number']).toBe(w.otp.mobile);
    expect(at(w.otp)['Account Created Date']).toMatch(/^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/);
    expect(at(w.draft.student)).toMatchObject({ 'First Name': 'Draft', 'Current Application Stage': 'Form not started' });
    expect(at(w.basic.student)).toMatchObject({
      'Step 1 Completion Status': 'Completed',
      'Step 2 Completion Status': 'Not completed',
      'Current Application Stage': 'Step 1 filled (Basic Details)',
    });
    expect(at(w.submitted.student)).toMatchObject({
      'Form Submission Status': 'Submitted',
      'Current Application Stage': 'Form submitted',
      'Current Verification Stage': 'Submitted: with the Auditor',
      'All Documents Verified': 'No',
      'Documents Verified': '0',
    });
    expect(at(w.submitted.student)['Form Submission Date']).toMatch(/^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/);
    expect(at(w.verifiedDocs.student)).toMatchObject({ 'All Documents Verified': 'Yes', 'All Documents Verified By': 'Program Auditor' });
    expect(at(w.waiting.student)).toMatchObject({
      'Current Verification Stage': 'Approved: waiting for a batch',
      'Approved by Auditor': 'Program Auditor',
      'Batch Name': '-',
      'Batch Assignment Date': '-',
    });
    expect(at(w.division.student)).toMatchObject({ 'Current Verification Stage': 'With Divisional Officer', 'Batch Name': 'Nashik Batch 1 (IPP-B-0001)', 'Batch District': 'Nashik' });
    expect(at(w.division.student)['Batch Assignment Date']).toMatch(/^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/);
    expect(at(w.returned.student)).toMatchObject({ 'Current Verification Stage': 'Sent back to the Auditor', 'Final Verification Status': 'Not verified' });
    expect(at(w.approved.student)).toMatchObject({
      'Current Verification Stage': 'Final approved',
      'Final Verification Status': 'Verified',
      'Final Verified By': 'Super Officer (Super Admin)',
    });
    expect(at(w.approved.student)['Final Verification Date']).toMatch(/^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/);
    /* The registration fields under their labels of Masters → Form fields, as the student's page reads them. */
    expect(at(w.submitted.student)).toMatchObject({ 'Date of Birth': '15/04/2003', 'PIN Code': '422001', District: 'Nashik' });
  });

  it('lists each document asked for, uploaded or not, verified or not, and never a file name, path or link', async () => {
    const w = await world();
    const documents = (await rows<{ code: string; name_en: string; required: boolean }>(
      `SELECT code, name_en, required FROM program_documents WHERE is_active AND deleted_at IS NULL ORDER BY display_order`,
    ));
    /* A document asked for after the students registered: not uploaded by anyone yet. */
    await pool.query(
      `INSERT INTO program_documents (code, name_en, kind, required, display_order, is_active) VALUES ('NEW_DOC', 'Bank Passbook', 'DOCUMENT', false, 999, true)`,
    );
    /* A document switched off since one student uploaded it: still listed for that student. */
    await pool.query(`UPDATE program_documents SET is_active = false WHERE code = $1`, [documents[0]!.code]);
    const book = await exported();
    const docs = book.sheet('Documents');
    const of = (s: TestStudent) => docs.filter((d) => d['Applicant Name'] === (s.id === w.otp.id ? accountName(s) : nameOf(s)));
    expect(book.header('Documents')).toEqual([
      'Applicant Registration ID',
      'Applicant Name',
      'Document Name',
      'Mandatory / Optional',
      'Upload Status',
      'Verification Status',
      'Uploaded Date',
      'Verified By',
      'Verified Date',
    ]);
    /* Submitted, not verified: every document uploaded (the switched-off one too), none verified; the new one missing. */
    const submitted = of(w.submitted.student);
    expect(submitted.map((d) => d['Document Name'])).toEqual([...documents.slice(1).map((d) => d.name_en), 'Bank Passbook', documents[0]!.name_en]);
    expect(submitted.find((d) => d['Document Name'] === 'Bank Passbook')).toMatchObject({
      'Mandatory / Optional': 'Optional',
      'Upload Status': 'No',
      'Verification Status': '-',
      'Uploaded Date': '-',
    });
    const uploaded = submitted.find((d) => d['Document Name'] === documents[1]!.name_en)!;
    expect(uploaded).toMatchObject({ 'Upload Status': 'Yes', 'Verification Status': 'Not verified', 'Verified By': '-' });
    expect(uploaded['Uploaded Date']).toMatch(/^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/);
    expect(uploaded['Mandatory / Optional']).toBe(documents[1]!.required ? 'Mandatory' : 'Optional');
    expect(uploaded['Applicant Name']).toBe('आशा Ramesh Testkar पाटील');
    /* Verified by the Auditor. */
    expect(of(w.verifiedDocs.student).find((d) => d['Document Name'] === documents[1]!.name_en)).toMatchObject({
      'Verification Status': 'Verified',
      'Verified By': 'Program Auditor',
    });
    /* No form yet: every document asked for now, none uploaded; the switched-off one not. */
    expect(of(w.otp).map((d) => [d['Document Name'], d['Upload Status']])).toEqual(
      [...documents.slice(1).map((d) => d.name_en), 'Bank Passbook'].map((n) => [n, 'No']),
    );
    /* Never a file's own name, its storage path or a link to it. */
    const stored = await rows<{ original_name: string; storage_key: string }>(`SELECT original_name, storage_key FROM application_files`);
    expect(stored.length).toBeGreaterThan(0);
    for (const f of stored) {
      expect(book.xml).not.toContain(f.original_name);
      expect(book.xml).not.toContain(f.storage_key);
    }
    expect(book.cells).not.toMatch(/https?:\/\/|\/files\/|\.pdf|\.jpe?g|\.png/i);
  });

  it('keeps the verification history in order: document checks, approvals, rejections, returns; cleared history left out', async () => {
    const w = await world();
    const code = (await one<{ document_code: string }>(
      `SELECT document_code FROM application_files WHERE application_id = $1 ORDER BY document_code LIMIT 1`,
      [w.submitted.applicationId],
    ))!.document_code;
    const verify = (verified: boolean) =>
      post(`/manage/applicants/${w.submitted.student.id}/documents/${code}/verify`, admin.token, { verified });
    expect((await verify(true)).status).toBe(200);
    expect((await verify(false)).status).toBe(200);
    expect((await verify(true)).status).toBe(200);
    /* Sent back to the candidate once, resubmitted. */
    await pool.query(
      `INSERT INTO application_returns (application_id, reason, panel_user_id, actor_name, created_at, resubmitted_at)
       VALUES ($1, 'Upload a clearer photo', $2, 'Program Auditor', now() - interval '2 hours', now() - interval '1 hour')`,
      [w.verifiedDocs.applicationId, admin.id],
    );
    const book = await exported();
    const history = book.sheet('Verification History');
    const of = (s: TestStudent) => history.filter((h) => h['Applicant Name'] === nameOf(s));
    const checks = of(w.submitted.student);
    expect(checks.map((h) => [h['Verification Action'], h['Previous Status'], h['New Status'], h['Verified By']])).toEqual([
      ['Document verified', 'Not verified', 'Verified', 'Program Auditor'],
      ['Document verification taken back', 'Verified', 'Not verified', 'Program Auditor'],
      ['Document verified', 'Not verified', 'Verified', 'Program Auditor'],
    ]);
    expect(new Set(checks.map((h) => h['Verification Stage']))).toEqual(new Set(['Document verification']));
    expect(checks[0]!['Applicant Registration ID']).toMatch(/^IPP-\d{6}$/);
    /* The approvals and the rejection of the form sent back, oldest first, with their reasons. */
    const moves = of(w.returned.student).filter((h) => h['Verification Stage'] !== 'Document verification');
    expect(moves.map((h) => [h['Verification Stage'], h['Verification Action'], h['Previous Status'], h['New Status'], h.Remarks])).toEqual([
      ['Auditor', 'Approved by Auditor', 'Submitted: with the Auditor', 'Approved: waiting for a batch', 'Every document checked'],
      ['Batch', 'Put into a batch', 'Approved: waiting for a batch', 'With Divisional Officer', '-'],
      ['Divisional Officer', 'Rejected by Divisional Officer', 'With Divisional Officer', 'Sent back to the Auditor', 'Photo is not clear'],
    ]);
    const dates = of(w.returned.student).map((h) => h['Verification Date']);
    expect(dates.every((d) => /^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/.test(d))).toBe(true);
    expect(of(w.approved.student).at(-1)).toMatchObject({
      'Verification Action': 'Approved by Super Admin',
      'New Status': 'Final approved',
      'Verified By': 'Super Officer (Super Admin)',
    });
    /* The return to the candidate and the resubmission. */
    expect(
      of(w.verifiedDocs.student)
        .filter((h) => h['Verification Stage'] !== 'Document verification')
        .map((h) => [h['Verification Action'], h['Verified By'], h.Remarks]),
    ).toEqual([
      ['Sent back to the candidate', 'Program Auditor', 'Upload a clearer photo'],
      ['Resubmitted by the candidate', 'Candidate', '-'],
    ]);
    /* A form not started has no history. */
    expect(of(w.otp)).toEqual([]);

    /* Clear History: the cleared rows are no longer exported; an ADMIN sees that the history was cleared, a VIEWER does not. */
    expect((await post(`/manage/applicants/${w.returned.student.id}/history/clear`, admin.token, {})).status).toBe(200);
    const forAdmin = (await exported()).sheet('Verification History').filter((h) => h['Applicant Name'] === nameOf(w.returned.student));
    expect(forAdmin.filter((h) => h['Verification Stage'] !== 'Document verification').map((h) => h['Verification Action'])).toEqual([
      'Approval history cleared',
    ]);
    const forViewer = (await exported('', viewer.token)).sheet('Verification History').filter((h) => h['Applicant Name'] === nameOf(w.returned.student));
    expect(forViewer.filter((h) => h['Verification Stage'] !== 'Document verification')).toEqual([]);
  });

  it('lists every follow-up, oldest first; a student without one is in Applicants only', async () => {
    const w = await world();
    const note = 'पुन्हा फोन करा. =HYPERLINK("http://example.test","x")';
    expect((await post(`/manage/applicants/${w.submitted.student.id}/follow-ups`, admin.token, { status: 'CALLED', note: 'First call' })).status).toBe(201);
    expect((await post(`/manage/applicants/${w.submitted.student.id}/follow-ups`, admin.token, { status: 'SECOND_CALL', note })).status).toBe(201);
    const book = await exported();
    expect(book.header('Follow-ups')).toEqual([
      'Applicant Registration ID',
      'Applicant Name',
      'Follow-up Status',
      'Follow-up Date',
      'Follow-up Time',
      'Follow-up Notes',
      'Created By',
    ]);
    const followUps = book.sheet('Follow-ups');
    expect(followUps.map((f) => [f['Applicant Name'], f['Follow-up Status'], f['Follow-up Notes'], f['Created By']])).toEqual([
      [nameOf(w.submitted.student), 'Follow-up call', 'First call', 'Program Auditor'],
      [nameOf(w.submitted.student), 'Second follow-up', note, 'Program Auditor'],
    ]);
    expect(followUps[0]!['Follow-up Date']).toMatch(/^\d{2}\/\d{2}\/\d{4}$/);
    expect(followUps[0]!['Follow-up Time']).toMatch(/^\d{2}:\d{2}$/);
    expect(row(book, w.submitted.student)).toMatchObject({
      'Follow-up Status': 'Second follow-up',
      'Last Follow-up By': 'Program Auditor',
      'Last Follow-up Notes': note,
      'Total Follow-ups': '2',
    });
    expect(row(book, w.draft.student)).toMatchObject({ 'Follow-up Status': '-', 'Last Follow-up Date': '-', 'Total Follow-ups': '0' });
  });

  it('keeps text as it is: Marathi, leading zeros, 0 and formula-like text; the Aadhaar number in full', async () => {
    const s = await makeApplication('SUBMITTED', {
      centre,
      account: { first_name: 'सुनीता', last_name: 'जाधव' },
      values: { pin_code: '012345', qualification_stream: '+cmd|calc', qualification_board: '@SUM(A1)' },
    });
    const book = await exported();
    const r = row(book, s.student);
    expect(r).toMatchObject({
      'First Name': 'सुनीता',
      'Last Name': 'जाधव',
      'PIN Code': '012345',
      'Documents Verified': '0',
    });
    expect(Object.values(r)).toContain('+cmd|calc');
    expect(Object.values(r)).toContain('@SUM(A1)');
    /* The whole Aadhaar number, as every export and every panel screen has it. */
    expect(Object.values(r)).toContain(s.aadhaar);
    expect(book.xml).not.toContain(`XXXX-XXXX-${s.aadhaar.slice(-4)}`);
  });

  it('leaves out the Trash, and the date of a Change Batch for a VIEWER (batch transfers are an ADMIN’s to see)', async () => {
    const w = await world();
    expect((await post(`/manage/applicants/${w.draft.student.id}/restore`, admin.token)).status).toBe(404);
    await pool.query(`UPDATE student_accounts SET manage_deleted_at = now() WHERE id = $1`, [w.draft.student.id]);
    const other = await makeBatch({ centre, by: admin, name: 'Nashik Batch 2', size: 30 });
    await pool.query(
      `INSERT INTO batch_transfers (application_id, original_batch_id, from_batch_id, to_batch_id, panel_user_id, actor_name, created_at)
       VALUES ($1, $2, $2, $3, $4, 'Program Auditor', now() + interval '5 minutes')`,
      [w.returned.applicationId, w.batch, other, admin.id],
    );
    await pool.query(`UPDATE applications SET batch_id = $2 WHERE id = $1`, [w.returned.applicationId, other]);
    const forAdmin = await exported();
    const forViewer = await exported('', viewer.token);
    for (const book of [forAdmin, forViewer]) {
      expect(emails(book)).not.toContain(w.draft.student.email);
      expect(book.sheet('Applicants')).toHaveLength(8);
      expect(row(book, w.returned.student)['Batch Name']).toBe('Nashik Batch 2 (IPP-B-0002)');
    }
    expect(row(forAdmin, w.returned.student)['Batch Assignment Date']).toMatch(/^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/);
    expect(row(forViewer, w.returned.student)['Batch Assignment Date']).toBe('-');
    /* Not moved: the date it was put into its batch, for both. */
    expect(row(forViewer, w.division.student)['Batch Assignment Date']).toMatch(/^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/);
  });

  it('writes nothing', async () => {
    await world();
    const state = () =>
      one<{ audits: number; changed: Date | null; accounts: Date | null; followUps: number }>(
        `SELECT (SELECT count(*)::int FROM audit_logs) AS audits, (SELECT max(updated_at) FROM applications) AS changed,
                (SELECT max(updated_at) FROM student_accounts) AS accounts, (SELECT count(*)::int FROM follow_ups) AS "followUps"`,
      );
    const before = await state();
    await exported();
    await exported('', viewer.token);
    expect(await state()).toEqual(before);
  });

  it('an empty list is a workbook of the headings only', async () => {
    const book = await exported('name=nobody-has-this-name');
    expect(book.names).toEqual(SHEETS);
    for (const name of SHEETS) expect(book.sheet(name)).toEqual([]);
    expect(book.header('Applicants')).toContain('Final Verification Status');
  });
});

describe('the workbook writer (lib/xlsx)', () => {
  it('refuses a sheet with more rows than Excel holds', async () => {
    const rowsOf = { length: SHEET_MAX_ROWS + 1 } as unknown as SheetRow[];
    await expect(xlsxBook([{ name: 'Big', rows: rowsOf }])).rejects.toThrow(/more rows than Excel can hold/);
  });

  it('writes a file of one or more sheets as a whole ZIP', async () => {
    const file = await xlsxBook([
      { name: 'One', rows: [{ cells: ['a', '0', '=1+1'], bold: true }], header: true },
      { name: 'Two: [x]', rows: [{ cells: ['b'] }] },
    ]);
    const parts = await unzip(file);
    const workbook = parts.find((p) => p.name === 'xl/workbook.xml')!.content.toString('utf8');
    expect(workbook).toContain('<sheet name="One" sheetId="1" r:id="rId1"/>');
    expect(workbook).toContain('<sheet name="Two   x " sheetId="2" r:id="rId2"/>'.replace('Two   x ', 'Two   x'));
    const first = parts.find((p) => p.name === 'xl/worksheets/sheet1.xml')!.content.toString('utf8');
    expect(first).toContain('<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>');
    expect(first).toContain('<autoFilter ref="A1:C1"/>');
    expect(first).toContain('<t xml:space="preserve">=1+1</t>');
    expect(first).not.toContain('<f>');
  });
});
