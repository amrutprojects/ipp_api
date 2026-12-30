import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../../src/config/env';
import { one, pool } from '../../src/db/pool';
import { NO_INVOICING_KEY } from '../../src/http/auth';
import { today } from '../../src/lib/dates';
import { apis } from '../../src/routes';
import { closeDatabase, resetDatabase } from '../helpers/db';
import {
  districtId,
  makeApplication,
  makeBatch,
  makeCentre,
  makePanelUser,
  optionId,
  PASSWORD,
  request,
  type TestApplication,
  type TestPanelUser,
} from '../helpers/factory';
import { detailsOf, get, post, UNKNOWN_ID } from '../panel/helpers';

/* The started batches, as the invoicing system reads them with its own key (GET /integrations/invoicing/batches). */
const KEY = 'test-invoicing-key-0123456789-abcdefghij';
const PATH = '/integrations/invoicing/batches';
let auditor: TestPanelUser;
let centre: string;
let course: string;
let batchId: string;
let students: TestApplication[];
beforeEach(async () => {
  Object.assign(env, { INVOICING_API_KEY: KEY });
  await resetDatabase();
  auditor = await makePanelUser('CENTRE', { name: 'Program Auditor' });
  centre = await makeCentre({ name: 'Nashik Center', code: 'NC-1' });
  course = await optionId('TECHNOLOGY', 'T01');
  /* 2 students in a batch of 3 places, both final approved: ready to start. */
  batchId = await makeBatch({ centre, by: auditor, name: 'Batch One', size: 3 });
  await pool.query(`UPDATE batches SET technology_id = $2 WHERE id = $1`, [batchId, course]);
  students = [
    await makeApplication('APPROVED', { centre, by: auditor, batch: batchId }),
    await makeApplication('APPROVED', { centre, by: auditor, batch: batchId }),
  ];
});
afterAll(async () => {
  Object.assign(env, { INVOICING_API_KEY: undefined });
  await closeDatabase();
});

const plus = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const login = () => ({ email: auditor.email, password: PASSWORD });
const start = (from: string, to: string, id = batchId) =>
  post(`/manage/batches/${id}/start`, auditor.token, { ...login(), start_date: from, end_date: to });
const end = (day: string) => post(`/manage/batches/${batchId}/end`, auditor.token, { ...login(), end_date: day });
/* A started batch that ran already: its dates put back. */
const setDates = (from: string | null, to: string | null, id = batchId) =>
  pool.query(`UPDATE batches SET start_date = $2, end_date = $3 WHERE id = $1`, [id, from, to]);
const read = (query = '') => get(`${PATH}${query}`, KEY);

describe('who may read the started batches', () => {
  it('answers the key only: none, a wrong one and a person’s session get the same 401, without data', async () => {
    expect((await start(today(), plus(today(), 90))).status).toBe(200);
    expect((await read()).status).toBe(200);
    const superAdmin = await makePanelUser('ADMIN');
    for (const token of [
      undefined,
      'wrong',
      `${KEY}x`,
      KEY.slice(0, -1),
      auditor.token,
      superAdmin.token,
      students[0]!.student.token,
    ]) {
      const res = await get(PATH, token);
      expect([res.status, res.body.message, res.body.error.code, res.body.data]).toEqual([
        401,
        'Authentication required',
        'UNAUTHORIZED',
        null,
      ]);
    }
  });

  it('opens nothing else with the key', async () => {
    const others = apis()
      .flatMap((a) => a.endpoints)
      .filter((e) => e.auth !== 'public' && e.auth !== 'invoicing');
    expect(others.length).toBeGreaterThan(100);
    /* On, so that its sign-in is what answers: while off it is 404 to everyone (docs/DISSOLVE_APPROVED_BATCH.md). */
    Object.assign(env, { DISSOLVE_APPROVED_BATCH: true });
    for (const e of others) {
      const res = await request(e.method, e.path.replace(/:docType/g, 'PHOTO').replace(/:[A-Za-z]+/g, UNKNOWN_ID), KEY);
      expect([e.method, e.path, res.status]).toEqual([e.method, e.path, 401]);
    }
    Object.assign(env, { DISSOLVE_APPROVED_BATCH: false });
    /* And it is the only endpoint of its kind, a reading one. */
    const own = apis()
      .flatMap((a) => a.endpoints)
      .filter((e) => e.auth === 'invoicing');
    expect(own.map((e) => [e.method, e.path])).toEqual([['get', PATH]]);
  });

  it('is switched off (503) while the key is not set', async () => {
    Object.assign(env, { INVOICING_API_KEY: undefined });
    for (const token of [undefined, KEY, 'undefined']) {
      const res = await get(PATH, token);
      expect([res.status, res.body.message, res.body.error.code]).toEqual([503, NO_INVOICING_KEY, 'SERVICE_UNAVAILABLE']);
    }
  });
});

describe('what it reads', () => {
  it('a batch once it is started, with the ids of the batch, course, centre and district, and the dates given then', async () => {
    let res = await read();
    expect([res.status, res.body.data, res.body.meta]).toEqual([200, [], { total: 0 }]);

    const [from, to] = [plus(today(), 2), plus(today(), 92)];
    expect((await start(from, to)).status).toBe(200);
    const b = (await one<{ code: string; started_at: Date; updated_at: Date }>(
      `SELECT code, started_at, updated_at FROM batches WHERE id = $1`,
      [batchId],
    ))!;
    const place = (await one<{ id: string; name: string }>(`SELECT id, name FROM districts WHERE id = $1`, [
      await districtId(),
    ]))!;
    const technology = (await one<{ code: string; name_en: string }>(`SELECT code, name_en FROM program_options WHERE id = $1`, [
      course,
    ]))!;
    res = await read();
    expect(res.body).toEqual({
      success: true,
      status: 200,
      message: 'Data retrieved successfully',
      data: [
        {
          id: batchId,
          code: b.code,
          name: 'Batch One',
          status: 'SCHEDULED',
          program: { code: 'IPP', name: '3 Month Internship Placement Program' },
          course: { id: course, code: technology.code, name: technology.name_en },
          centre: { id: centre, code: 'NC-1', name: 'Nashik Center' },
          district: { id: place.id, name: place.name },
          size: 3,
          students: 2,
          start_date: from,
          end_date: to,
          started_at: b.started_at.toISOString(),
          ended_at: null,
          updated_at: b.updated_at.toISOString(),
        },
      ],
      meta: { total: 1 },
    });
    /* The number the Auditor sees on the batch. */
    const seen = (await get(`/manage/batches/${batchId}`, auditor.token)).body.data;
    expect(res.body.data[0].students).toBe(seen.students);
  });

  it('keeps an ended batch in the list, with its real end date; a date gone by alone does not end it', async () => {
    await start(today(), plus(today(), 90));
    expect((await read()).body.data[0]).toMatchObject({ status: 'ONGOING', ended_at: null });
    const planned = plus(today(), -5);
    await setDates(plus(today(), -95), planned);
    expect((await read()).body.data[0]).toMatchObject({ id: batchId, status: 'END_DUE', end_date: planned, ended_at: null });

    const real = plus(today(), -1);
    expect((await end(real)).status).toBe(200);
    const res = await read();
    expect(res.body.meta).toEqual({ total: 1 });
    expect(res.body.data[0]).toMatchObject({ id: batchId, status: 'ENDED', end_date: real, students: 2 });
    expect(Math.abs(Date.parse(res.body.data[0].ended_at) - Date.now())).toBeLessThan(60_000);
  });

  it('a batch started now with past dates: its end date reached; started_from goes by its start date, not by when it was started', async () => {
    const [from, to] = [plus(today(), -100), plus(today(), -10)];
    expect((await start(from, to)).status).toBe(200);
    const res = await read();
    expect(res.body.data).toMatchObject([{ id: batchId, status: 'END_DUE', start_date: from, end_date: to, ended_at: null }]);
    expect(Math.abs(Date.parse(res.body.data[0].started_at) - Date.now())).toBeLessThan(60_000);
    expect((await read(`?started_from=${from}`)).body.meta).toEqual({ total: 1 });
    expect((await read(`?started_from=${today()}`)).body.meta).toEqual({ total: 0 });
  });

  it('keeps the ids when the centre and the course are renamed', async () => {
    await start(today(), plus(today(), 90));
    await pool.query(`UPDATE centres SET name = 'Nashik Road Center' WHERE id = $1`, [centre]);
    await pool.query(`UPDATE program_options SET name_en = 'Renamed Course' WHERE id = $1`, [course]);
    expect((await read()).body.data[0]).toMatchObject({
      centre: { id: centre, code: 'NC-1', name: 'Nashik Road Center' },
      course: { id: course, name: 'Renamed Course' },
    });
  });

  it('lists in the order of starting; started_from leaves out the batches that start earlier or have no start date', async () => {
    const second = await makeBatch({ centre, by: auditor, name: 'Batch Two' });
    await makeApplication('APPROVED', { centre, by: auditor, batch: second });
    const undated = await makeBatch({ centre, by: auditor, name: 'Batch Three' });
    await makeApplication('APPROVED', { centre, by: auditor, batch: undated });
    for (const id of [second, batchId, undated]) expect((await start(today(), plus(today(), 90), id)).status).toBe(200);
    await setDates('2026-11-30', '2027-02-28', second);
    await setDates('2026-12-01', '2027-02-28');
    /* Started before the start asked for dates, and without a technology. */
    await setDates(null, null, undated);
    const ids = async (query = '') => (await read(query)).body.data.map((b: { id: string }) => b.id);
    expect(await ids()).toEqual([second, batchId, undated]);
    expect(await ids('?started_from=')).toEqual([second, batchId, undated]);
    expect(await ids('?started_from=2026-12-01')).toEqual([batchId]);
    expect(await ids('?started_from=2026-12-02')).toEqual([]);
    expect((await read()).body.data[2]).toMatchObject({ course: null, start_date: null, end_date: null });
  });

  it('refuses a wrong day and an unknown parameter (422)', async () => {
    for (const day of ['abc', '2026-02-30', '01/12/2026']) {
      const res = await read(`?started_from=${day}`);
      expect([res.status, detailsOf(res)]).toEqual([
        422,
        [{ field: 'query.started_from', message: 'Enter a valid date (YYYY-MM-DD)' }],
      ]);
    }
    const res = await read('?page=2');
    expect([res.status, detailsOf(res)]).toEqual([422, [{ field: 'query.page', message: 'Unknown field' }]]);
  });

  it('holds nothing of a student or a panel user, and changes nothing', async () => {
    await start(today(), plus(today(), 90));
    const state = () =>
      one(
        `SELECT (SELECT count(*) FROM audit_logs) AS audits, (SELECT count(*) FROM batch_runs) AS runs,
                (SELECT jsonb_agg(to_jsonb(b) ORDER BY b.id) FROM batches b) AS batches,
                (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM applications a) AS applications`,
      );
    const before = await state();
    const res = await read();
    expect(await state()).toEqual(before);
    const codes = await pool.query<{ registration_code: string; registration_number: string }>(
      `SELECT registration_code, registration_number FROM applications WHERE batch_id = $1`,
      [batchId],
    );
    const secret = [
      ...students.flatMap(({ student: s, applicationId, aadhaar }) => [
        s.id,
        s.first_name,
        s.last_name,
        s.email,
        s.mobile,
        applicationId,
        aadhaar,
      ]),
      ...codes.rows.flatMap((r) => [r.registration_code, r.registration_number]),
      ...[auditor.id, auditor.name, auditor.email, auditor.username],
    ];
    expect(secret).toHaveLength(students.length * 9 + 4);
    for (const value of secret) expect(res.text).not.toContain(value);
  });
});
