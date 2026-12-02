import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { one, pool, rows } from '../../src/db/pool';
import { columnName } from '../../src/lib/xlsx';
import { closeDatabase, resetDatabase } from '../helpers/db';
import {
  addFile,
  makeAccount,
  makeApplication,
  makeBatch,
  makeCentre,
  makePanelUser,
  optionId,
  type State,
  type TestApplication,
  type TestPanelUser,
} from '../helpers/factory';
import { bytes, get, unzip, UNKNOWN_ID } from './helpers';

let admin: TestPanelUser;
let viewer: TestPanelUser;
let centre: string;
beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('ADMIN', { name: 'Program Auditor' });
  viewer = await makePanelUser('VIEWER');
  centre = await makeCentre({ name: 'Nashik Center', code: 'NC-1' });
});
afterAll(closeDatabase);

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const path = (batch: string) => `/manage/batches/${batch}/export.xlsx`;

const unescapeXml = (v: string) =>
  v.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
const columnIndex = (name: string) => [...name].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;

interface Workbook {
  xml: string;
  /* Every row of the sheet, as text ('' = an empty cell). */
  sheet: string[][];
  summary: Record<string, string>;
  header: string[];
  /* The students' rows, each by its column's heading. */
  students: Record<string, string>[];
}

/* Reads the workbook as Excel would: its parts, its one sheet, the summary on top and the students' table under it. */
async function read(file: Buffer): Promise<Workbook> {
  const parts = await unzip(file);
  expect(parts.map((p) => p.name).sort()).toEqual(
    [
      '[Content_Types].xml',
      '_rels/.rels',
      'xl/_rels/workbook.xml.rels',
      'xl/styles.xml',
      'xl/workbook.xml',
      'xl/worksheets/sheet1.xml',
    ].sort(),
  );
  const xml = parts.find((p) => p.name === 'xl/worksheets/sheet1.xml')!.content.toString('utf8');
  const sheet: string[][] = [];
  for (const [, r, body] of xml.matchAll(/<row r="(\d+)">([\s\S]*?)<\/row>/g)) {
    const row: string[] = [];
    for (const [, col, type, text] of body!.matchAll(/<c r="([A-Z]+)\d+" t="(\w+)"[^>]*><is><t xml:space="preserve">([\s\S]*?)<\/t><\/is><\/c>/g)) {
      /* Every cell is text: never a number or a formula. */
      expect(type).toBe('inlineStr');
      row[columnIndex(col!)] = unescapeXml(text!);
    }
    sheet[Number(r) - 1] = Array.from(row, (v) => v ?? '');
  }
  const title = sheet.findIndex((r) => r[0] === 'Students in this batch');
  expect(title).toBeGreaterThan(0);
  const summary = Object.fromEntries(sheet.slice(0, title).filter((r) => r.length).map((r) => [r[0], r[1]]));
  const header = sheet[title + 1]!;
  const students = sheet.slice(title + 2).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
  return { xml, sheet, summary, header, students };
}

const download = async (batch: string, token = admin.token) => {
  const res = await bytes(path(batch), token);
  expect(res.status).toBe(200);
  return { res, book: await read(res.body as Buffer) };
};

const member = (state: State, batch: string, values: Record<string, string> = {}, account = {}) =>
  makeApplication(state, { centre, by: admin, batch, values, account });

const regOf = async (a: TestApplication) =>
  (await one<{ code: string }>(`SELECT registration_code AS code FROM applications WHERE id = $1`, [a.applicationId]))!.code;
const rowOf = async (book: Workbook, a: TestApplication) => {
  const code = await regOf(a);
  const found = book.students.filter((s) => s['Registration ID'] === code);
  expect(found).toHaveLength(1);
  return found[0]!;
};

const addField = (key: string, label: string, o: { active?: boolean; step?: 1 | 2; order?: number; type?: string } = {}) =>
  pool.query(
    `INSERT INTO program_fields (key, step, type, label_en, required, is_custom, is_active, display_order)
     VALUES ($1, $2, $3, $4, false, true, $5, $6)`,
    [key, o.step ?? 2, o.type ?? 'TEXT', label, o.active ?? true, o.order ?? 900],
  );
const setField = (key: string, set: string, value: unknown) =>
  pool.query(`UPDATE program_fields SET ${set} = $2 WHERE key = $1`, [key, value]);
const addDocument = (code: string, name: string, active = true) =>
  pool.query(
    `INSERT INTO program_documents (code, name_en, kind, required, is_active, display_order) VALUES ($1, $2, 'DOCUMENT', false, $3, 900)`,
    [code, name, active],
  );

describe('GET /manage/batches/:id/export.xlsx', () => {
  it('exports the saved details and exactly one row per student of the batch, across pages and approval stages', async () => {
    const tech = await optionId('TECHNOLOGY', 'T01');
    const batch = await makeBatch({ centre, by: admin, name: 'Nashik Batch – मार्च', size: 30 });
    await pool.query(
      `UPDATE batches SET start_date = '2026-01-05', end_date = '2026-04-05', delivery_mode = 'BLENDED', technology_id = $2 WHERE id = $1`,
      [batch, tech],
    );
    /* 30 students: more than one page of any list (25), at every place a student of a batch can be. */
    const states: State[] = ['DIVISION', 'APPROVED', 'RETURNED'];
    const members: TestApplication[] = [];
    for (let i = 0; i < 30; i++) members.push(await member(states[i % 3]!, batch));
    await pool.query(`UPDATE applications SET approval_stage = 'COEP' WHERE id = $1`, [members[0]!.applicationId]);
    await pool.query(`UPDATE applications SET approval_stage = 'HEAD_OFFICE' WHERE id = $1`, [members[3]!.applicationId]);
    /* Not of this batch: another batch's student, one waiting for a batch, and one whose form was never submitted. */
    const otherBatch = await makeBatch({ centre, by: admin, name: 'Other batch' });
    const outsiders = [await member('DIVISION', otherBatch), await makeApplication('BATCH', { centre, by: admin })];
    await makeAccount();

    const { res, book } = await download(batch);
    expect(res.headers['content-type']).toBe(XLSX);
    expect(res.headers['content-disposition']).toContain(`filename*=UTF-8''${encodeURIComponent('Nashik Batch – मार्च.xlsx')}`);
    expect(res.headers['cache-control']).toBe('private, no-store');

    const techName = (await one<{ n: string }>(`SELECT name_en AS n FROM program_options WHERE id = $1`, [tech]))!.n;
    expect(book.summary).toEqual({
      'Batch name': 'Nashik Batch – मार्च',
      Centre: 'Nashik Center (NC-1)',
      'Start date': '05/01/2026',
      'End date': '05/04/2026',
      'Delivery mode': 'Blended',
      Technology: `${techName} (T01)`,
      'Total students in this batch': '30',
    });
    expect(book.students).toHaveLength(30);
    expect(book.students.map((s) => s['Sr. No.'])).toEqual(Array.from({ length: 30 }, (_, i) => String(i + 1)));
    const codes = book.students.map((s) => s['Registration ID']).sort();
    expect(codes).toEqual((await Promise.all(members.map(regOf))).sort());
    for (const o of outsiders) expect(codes).not.toContain(await regOf(o));
    /* The same students the batch page lists. */
    const page = await get(`/manage/batches/${batch}`, admin.token);
    expect(page.body.data.members).toHaveLength(30);
    expect(page.body.data.students).toBe(30);
  });

  it('shows the saved batch, not what is being typed: a batch without dates, technology or code shows "-"', async () => {
    const batch = await makeBatch({ centre, by: admin, name: 'Plain: batch?' });
    await member('DIVISION', batch);
    const { res, book } = await download(batch);
    expect(res.headers['content-disposition']).toContain(`filename*=UTF-8''${encodeURIComponent('Plain_ batch_.xlsx')}`);
    expect(book.summary['Start date']).toBe('-');
    expect(book.summary['End date']).toBe('-');
    expect(book.summary.Technology).toBe('-');
    expect(book.summary['Delivery mode']).toBe('Offline (classroom)');
    expect(book.summary['Total students in this batch']).toBe('1');
  });

  it('builds the columns from the fields at each export: added later, switched off, renamed, reordered', async () => {
    const batch = await makeBatch({ centre, by: admin, size: 2 });
    await addField('x_college_name', 'College Name (Final Year)', { active: false });
    await setField('landmark', 'is_active', true);
    /* A submitted before College Name was asked; B after, with an answer. */
    const a = await member('DIVISION', batch, { last_name: 'Patil' }, { first_name: 'Asha', last_name: 'Patil' });
    await setField('x_college_name', 'is_active', true);
    const b = await member('APPROVED', batch, { last_name: 'जोशी', x_college_name: 'शासकीय तंत्रनिकेतन, Nashik' }, { first_name: 'Bina' });
    await addField('x_unused', 'Unused field', { active: false });

    let { book } = await download(batch);
    expect(book.header).toContain('College Name (Final Year)');
    expect(book.header).toContain('Landmark');
    expect(book.header).not.toContain('Unused field');
    expect((await rowOf(book, a))['College Name (Final Year)']).toBe('-');
    expect((await rowOf(book, b))['College Name (Final Year)']).toBe('शासकीय तंत्रनिकेतन, Nashik');

    /* Last Name switched off: it stays, with both surnames; Landmark switched off and answered by no one: gone. */
    await setField('last_name', 'is_active', false);
    await setField('landmark', 'is_active', false);
    ({ book } = await download(batch));
    expect(book.header).toContain('Last Name');
    expect((await rowOf(book, a))['Last Name']).toBe('Patil');
    expect((await rowOf(book, b))['Last Name']).toBe('जोशी');
    expect(book.header).not.toContain('Landmark');

    /* Renamed and moved to the top of step 1: the answers follow the field's key. */
    await setField('x_college_name', 'label_en', 'Institute Name');
    await pool.query(`UPDATE program_fields SET step = 1, display_order = 0, created_at = '2000-01-01' WHERE key = 'x_college_name'`);
    ({ book } = await download(batch));
    expect(book.header).not.toContain('College Name (Final Year)');
    expect(book.header.slice(0, 3)).toEqual(['Sr. No.', 'Registration ID', 'Institute Name']);
    expect((await rowOf(book, b))['Institute Name']).toBe('शासकीय तंत्रनिकेतन, Nashik');
    expect((await rowOf(book, a))['Institute Name']).toBe('-');

    /* Every field column in the order of Masters → Form fields. */
    const listed = await rows<{ label: string }>(
      `SELECT label_en AS label FROM program_fields WHERE deleted_at IS NULL ORDER BY step, display_order, created_at, key`,
    );
    const fieldColumns = book.header.slice(2).filter((h) => listed.some((f) => f.label === h));
    expect(fieldColumns).toEqual(listed.map((f) => f.label).filter((l) => fieldColumns.includes(l)));
  });

  it('keeps values as they are: 0, No, leading zeros, Marathi; a missing one is "-"; the Aadhaar number masked', async () => {
    const batch = await makeBatch({ centre, by: admin });
    await addField('x_roll_number', 'Roll Number');
    await addField('x_backlogs', 'Backlogs', { type: 'NUMBER' });
    const a = await member('DIVISION', batch, {
      father_name: 'रमेश पाटील',
      score: '0',
      disability_status: 'No',
      x_roll_number: '000123',
      x_backlogs: '0',
      pin_code: '012345',
    });
    const { book } = await download(batch);
    const row = await rowOf(book, a);
    expect(row['Father Name']).toBe('रमेश पाटील');
    expect(row.Score).toBe('0');
    expect(row['Person with Disability']).toBe('No');
    expect(row['Roll Number']).toBe('000123');
    expect(row.Backlogs).toBe('0');
    expect(row['PIN Code']).toBe('012345');
    /* Active, not answered. */
    expect(row.Landmark).toBe('-');
    /* Names of choices, not their stored ids. */
    expect(row['Center Name']).toBe('Nashik Center');
    expect(book.xml).not.toContain(centre);
    expect(row['Aadhaar Number']).toContain(a.aadhaar.slice(-4));
    expect(book.xml).not.toContain(a.aadhaar);
  });

  it('says Yes or No for each document by its upload record, never its file', async () => {
    const batch = await makeBatch({ centre, by: admin, size: 2 });
    const a = await member('DIVISION', batch);
    const b = await member('DIVISION', batch);
    /* Asked for after both submitted; A uploads it since. */
    await addDocument('INTERNSHIP_LETTER', 'Internship Letter');
    await addFile(a.applicationId, 'INTERNSHIP_LETTER');
    /* Switched off: one with an upload of A stays, one nobody uploaded is left out. */
    await addDocument('OLD_NOC', 'Old NOC');
    await addFile(a.applicationId, 'OLD_NOC');
    await pool.query(`UPDATE program_documents SET is_active = false WHERE code = 'OLD_NOC'`);
    await addDocument('UNUSED_DOC', 'Unused document', false);
    /* B's photo upload is gone. */
    await pool.query(`DELETE FROM application_files WHERE application_id = $1 AND document_code = 'PHOTO'`, [b.applicationId]);

    const { book } = await download(batch);
    const ra = await rowOf(book, a);
    const rb = await rowOf(book, b);
    expect([ra['Internship Letter'], rb['Internship Letter']]).toEqual(['Yes', 'No']);
    expect([ra['Old NOC'], rb['Old NOC']]).toEqual(['Yes', 'No']);
    expect(book.header).not.toContain('Unused document');
    expect([ra.Photo, rb.Photo]).toEqual(['Yes', 'No']);
    const active = await rows<{ name: string }>(`SELECT name_en AS name FROM program_documents WHERE is_active ORDER BY display_order`);
    for (const d of active) expect(book.header).toContain(d.name);
    /* No file names, links or storage paths: the cells hold only the names of the documents and Yes / No. */
    const files = await rows<{ storage_key: string; original_name: string }>(
      `SELECT storage_key, original_name FROM application_files WHERE application_id = ANY($1::uuid[])`,
      [[a.applicationId, b.applicationId]],
    );
    const cells = book.sheet.flat().join('\n');
    for (const f of files) {
      expect(cells).not.toContain(f.original_name);
      expect(cells).not.toContain(f.storage_key);
    }
    expect(cells).not.toMatch(/\.pdf|https?:|\/files\//i);
    const documentNames = new Set([...active.map((d) => d.name), 'Internship Letter', 'Old NOC']);
    for (const row of [ra, rb])
      for (const [h, v] of Object.entries(row)) if (documentNames.has(h)) expect(['Yes', 'No']).toContain(v);
  });

  it('is for any panel login, as the batch is; refused without one, 404 for an unknown batch', async () => {
    const batch = await makeBatch({ centre, by: admin });
    await member('DIVISION', batch);
    expect((await get(path(batch))).status).toBe(401);
    const student = await makeAccount();
    expect((await get(path(batch), student.token)).status).toBe(401);
    expect((await bytes(path(batch), viewer.token)).status).toBe(200);
    expect((await get(path(UNKNOWN_ID), admin.token)).status).toBe(404);
    expect((await get('/manage/batches/not-an-id/export.xlsx', admin.token)).status).toBe(404);
    await pool.query(`UPDATE batches SET deleted_at = now() WHERE id = $1`, [batch]);
    expect((await get(path(batch), admin.token)).status).toBe(404);
  });

  it('changes nothing', async () => {
    const batch = await makeBatch({ centre, by: admin });
    await addField('x_later', 'Later field', { active: false });
    await member('DIVISION', batch);
    const state = () =>
      one(
        `SELECT (SELECT json_agg(t ORDER BY t.id) FROM (SELECT id, data, updated_at, approval_stage, batch_id FROM applications) t) AS apps,
                (SELECT json_agg(t ORDER BY t.id) FROM (SELECT id, label_en, is_active, updated_at FROM program_fields) t) AS fields,
                (SELECT json_agg(t ORDER BY t.id) FROM (SELECT id, name_en, is_active, updated_at FROM program_documents) t) AS docs,
                (SELECT json_agg(t ORDER BY t.id) FROM (SELECT id, name, updated_at FROM batches) t) AS batches,
                (SELECT count(*) FROM application_files) AS files, (SELECT count(*) FROM audit_logs) AS audits,
                (SELECT count(*) FROM link_outbox) AS outbox`,
      );
    const before = await state();
    await download(batch);
    await download(batch, viewer.token);
    expect(await state()).toEqual(before);
  });
});

describe('columnName', () => {
  it('names columns as Excel does', () => {
    expect([0, 25, 26, 51, 52, 701, 702].map(columnName)).toEqual(['A', 'Z', 'AA', 'AZ', 'BA', 'ZZ', 'AAA']);
  });
});
