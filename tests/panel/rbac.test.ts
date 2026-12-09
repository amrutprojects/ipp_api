import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../../src/db/pool';
import { NOT_ALLOWED } from '../../src/http/auth';
import { PERMISSIONS } from '../../src/program/permissions';
import { closeDatabase, resetDatabase } from '../helpers/db';
import {
  makeApplication,
  makeBatch,
  makeCentre,
  makePanelUser,
  optionId,
  request,
  type TestApplication,
  type TestPanelUser,
} from '../helpers/factory';
import { applicationRow, detailsOf, get, patch, post, put, setBatchSize } from './helpers';

/*
 * Permissions and centre-wise data: a user may do what their role (and own grants and denials) allows, and only with the
 * students and batches of their centres; another centre's record is answered as one that does not exist.
 */
let admin: TestPanelUser;
let mine: string;
let theirs: string;
let local: TestPanelUser;
beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('ADMIN', { name: 'Super Auditor' });
  mine = await makeCentre({ name: 'Nashik Centre' });
  theirs = await makeCentre({ name: 'Other Centre' });
  /* Every permission, one centre. */
  local = await makePanelUser({ permissions: [...PERMISSIONS] }, { name: 'Local Auditor', centres: [mine] });
});
afterAll(closeDatabase);

const ids = (list: TestApplication[]) => list.map((a) => a.student.id);
const listed = async (path: string, token = local.token) =>
  ((await get(path, token)).body.data as { id: string }[]).map((r) => r.id).sort();
const create = async (students: string[], over: object = {}, token = local.token) =>
  post('/manage/batches', token, {
    name: `Batch ${Math.random().toString(36).slice(2, 8)}`,
    centre_id: mine,
    ids: students,
    technology: await optionId('TECHNOLOGY', 'T01'),
    ...over,
  });

describe('permissions', () => {
  it('a missing permission is 403 with the NOT_ALLOWED message; one granted to the user alone is enough', async () => {
    const reader = await makePanelUser({ permissions: ['students.view'] });
    const s = await makeApplication('SUBMITTED', { centre: mine, by: admin });
    expect((await get(`/manage/applicants/${s.student.id}`, reader.token)).status).toBe(200);
    const refused = await post(`/manage/applicants/${s.student.id}/follow-ups`, reader.token, {});
    expect([refused.status, refused.body.message, refused.body.error.code]).toEqual([403, NOT_ALLOWED, 'FORBIDDEN']);
    expect((await get('/manage/batches', reader.token)).status).toBe(403);
    await pool.query(`INSERT INTO user_permissions (user_id, permission, allowed) VALUES ($1, 'batches.view', true)`, [reader.id]);
    expect((await get('/manage/batches', reader.token)).status).toBe(200);
    /* A denial of the user's own wins over the role. */
    await pool.query(`INSERT INTO user_permissions (user_id, permission, allowed) VALUES ($1, 'students.view', false)`, [reader.id]);
    expect((await get(`/manage/applicants/${s.student.id}`, reader.token)).status).toBe(200); // batches.view also opens it
    await pool.query(`UPDATE user_permissions SET allowed = false WHERE user_id = $1`, [reader.id]);
    expect((await get(`/manage/applicants/${s.student.id}`, reader.token)).status).toBe(403);
  });

  it('with batches.edit but not link.manage, retries the Sarthi messages of a batch of the user’s centres only', async () => {
    const editor = await makePanelUser({ permissions: ['batches.edit'] }, { centres: [mine] });
    const [own, other] = [await makeBatch({ centre: mine, by: admin }), await makeBatch({ centre: theirs, by: admin })];
    expect((await post('/manage/link/retry', editor.token, { batch_id: own })).body.data).toEqual({ retried: 0 });
    for (const body of [{ batch_id: other }, {}]) {
      const res = await post('/manage/link/retry', editor.token, body);
      expect([res.status, res.body.message]).toEqual([403, NOT_ALLOWED]);
    }
    expect((await post('/manage/link/retry', local.token, {})).status).toBe(200);
  });

  it('the Super Admin may do everything, at every centre', async () => {
    const me = (await get('/manage/me', admin.token)).body.data;
    expect(me).toMatchObject({ is_super: true, centres: null, all_centres: true });
    expect(me.permissions).toEqual([...PERMISSIONS].sort());
    const s = await makeApplication('SUBMITTED', { centre: theirs, by: admin });
    expect((await get(`/manage/applicants/${s.student.id}`, admin.token)).status).toBe(200);
  });
});

describe('centre-wise data', () => {
  it("lists only the students of the user's centres; another centre's student is not found", async () => {
    const a = await makeApplication('SUBMITTED', { centre: mine, by: admin });
    const b = await makeApplication('SUBMITTED', { centre: theirs, by: admin });
    expect(await listed('/manage/applicants')).toEqual([a.student.id]);
    expect(await listed('/manage/applicants', admin.token)).toEqual(ids([a, b]).sort());
    expect((await get('/manage/summary', local.token)).body.data.total).toBe(1);
    expect((await get('/manage/summary', admin.token)).body.data.total).toBe(2);
    /* Filters offer the user's centres only. */
    expect(((await get('/manage/filters', local.token)).body.data.centres as { id: string }[]).map((c) => c.id)).toEqual([mine]);
    for (const path of [
      `/manage/applicants/${b.student.id}`,
      `/manage/applicants/${b.student.id}/follow-ups`,
      `/manage/applicants/${b.student.id}/documents.zip`,
    ]) {
      const res = await get(path, local.token);
      expect([path, res.status, res.body.message]).toEqual([path, 404, 'Student not found']);
    }
    expect((await put(`/manage/applicants/${b.student.id}/form`, local.token, { data: { landmark: 'x' } })).status).toBe(404);
  });

  it("follows the student's centre: a student moved to another centre leaves the user's reach", async () => {
    const a = await makeApplication('SUBMITTED', { centre: mine, by: admin });
    expect((await get(`/manage/applicants/${a.student.id}`, local.token)).status).toBe(200);
    /* The user cannot move a student out of their centres themselves. */
    expect(detailsOf(await put(`/manage/applicants/${a.student.id}/form`, local.token, { data: { centre_id: theirs } }))).toEqual([
      { field: 'body.centre_id', message: 'Choose one of your centres' },
    ]);
    /* The Super Admin can; the form's Center Name becomes the student's centre. */
    expect((await put(`/manage/applicants/${a.student.id}/form`, admin.token, { data: { centre_id: theirs } })).status).toBe(200);
    expect((await get(`/manage/applicants/${a.student.id}`, local.token)).status).toBe(404);
  });

  it('approves only the selected students of the user’s centres; the others are skipped', async () => {
    const a = await makeApplication('VERIFIED_DOCS', { centre: mine, by: admin });
    const b = await makeApplication('VERIFIED_DOCS', { centre: theirs, by: admin });
    const res = await post('/manage/applicants/approve-selected', local.token, { ids: ids([a, b]), reason: 'Checked' });
    expect(res.body.data).toEqual({ approved: 1, skipped: 1 });
    expect((await applicationRow(a.student.id)).approval_stage).toBe('BATCH');
    expect((await applicationRow(b.student.id)).approval_stage).toBe(null);
  });

  it("lists only the batches of the user's centres; another centre's batch is not found", async () => {
    const own = await makeBatch({ centre: mine, by: admin });
    const other = await makeBatch({ centre: theirs, by: admin });
    expect(await listed('/manage/batches')).toEqual([own]);
    expect(await listed('/manage/batches', admin.token)).toEqual([own, other].sort());
    const res = await get(`/manage/batches/${other}`, local.token);
    expect([res.status, res.body.message]).toEqual([404, 'Batch not found']);
    expect((await patch(`/manage/batches/${other}`, local.token, { name: 'Mine now' })).status).toBe(404);
  });

  it("sees the activity of the users of their centres, and their own; the overview is the Super Admin's", async () => {
    const colleague = await makePanelUser({ permissions: ['students.view', 'followups.create'] }, { centres: [mine] });
    const stranger = await makePanelUser({ permissions: ['students.view', 'followups.create'] }, { centres: [theirs] });
    const a = await makeApplication('SUBMITTED', { centre: mine, by: admin });
    const b = await makeApplication('SUBMITTED', { centre: theirs, by: admin });
    const status = (await get('/manage/follow-up-statuses', admin.token)).body.data[0];
    const note = { status: status.code, note: 'Called the candidate' };
    expect((await post(`/manage/applicants/${a.student.id}/follow-ups`, colleague.token, note)).status).toBe(201);
    expect((await post(`/manage/applicants/${b.student.id}/follow-ups`, stranger.token, note)).status).toBe(201);
    const who = async (token: string) =>
      [...new Set(((await get('/manage/activity', token)).body.data as { user_id: string }[]).map((r) => r.user_id))].sort();
    expect(await who(local.token)).toEqual([colleague.id]);
    expect(await who(admin.token)).toEqual([colleague.id, stranger.id].sort());
    expect((await get('/manage/overview', local.token)).status).toBe(403);
    const overview = (await get('/manage/overview', admin.token)).body.data;
    expect(overview.centres).toEqual({ total: 2, active: 2, inactive: 0 });
    expect(overview.students_by_centre).toEqual(
      expect.arrayContaining([
        { id: mine, name: 'Nashik Centre', code: expect.any(String), count: 1 },
        { id: theirs, name: 'Other Centre', code: expect.any(String), count: 1 },
      ]),
    );
  });
});

describe('batches of a centre', () => {
  it('are made only at one of the user’s centres, of its own students', async () => {
    const [a, b] = [await makeApplication('BATCH', { centre: mine, by: admin }), await makeApplication('BATCH', { centre: theirs, by: admin })];
    /* Another centre is not one the user knows. */
    expect(detailsOf(await create(ids([a]), { centre_id: theirs }))).toEqual([{ field: 'body.centre_id', message: 'Centre not found' }]);
    /* A student of another centre is refused, also to the Super Admin. */
    expect(detailsOf(await create(ids([a, b]), {}, admin.token))).toEqual([
      { field: 'body.ids', message: '1 student of the selected are not students of this centre.' },
    ]);
    expect((await applicationRow(b.student.id)).batch_id).toBe(null);
    const made = await create(ids([a]));
    expect(made.status).toBe(201);
    expect(made.body.data).toMatchObject({ centre: { id: mine }, students: 1 });
  });

  it("are as big as the centre's batch size", async () => {
    await setBatchSize(1, mine);
    await setBatchSize(5, theirs);
    const two = [await makeApplication('BATCH', { centre: mine, by: admin }), await makeApplication('BATCH', { centre: mine, by: admin })];
    expect(detailsOf(await create(ids(two)))).toEqual([
      { field: 'body.ids', message: 'A batch of Nashik Centre can have at most 1 student (Settings → Batch size); 2 selected.' },
    ]);
    await put(`/manage/centres/${mine}/settings/batch`, local.token, { size: 2 });
    const made = await create(ids(two));
    expect(made.status).toBe(201);
    expect(made.body.data.size).toBe(2);
  });

  it('take in only students of their centre with Add Candidates', async () => {
    const batch = await makeBatch({ centre: mine, by: admin, size: 3 });
    const [a, b] = [await makeApplication('BATCH', { centre: mine, by: admin }), await makeApplication('BATCH', { centre: theirs, by: admin })];
    expect(detailsOf(await post(`/manage/batches/${batch}/members`, admin.token, { ids: ids([b]) }))).toEqual([
      { field: 'body.ids', message: '1 student of the selected are not students of Nashik Centre.' },
    ]);
    expect((await post(`/manage/batches/${batch}/members`, local.token, { ids: ids([a]) })).status).toBe(200);
    expect((await applicationRow(a.student.id)).batch_id).toBe(batch);
    expect((await applicationRow(b.student.id)).batch_id).toBe(null);
  });

  it('move a student only within the centre (OTHER_CENTRE)', async () => {
    const from = await makeBatch({ centre: mine, by: admin, size: 2 });
    const elsewhere = await makeBatch({ centre: theirs, by: admin, size: 2 });
    const s = await makeApplication('RETURNED', { centre: mine, by: admin, batch: from });
    const res = await request('post', `/manage/applicants/${s.student.id}/batch`, admin.token).send({ batch_id: elsewhere });
    expect([res.status, res.body.error.code]).toEqual([409, 'OTHER_CENTRE']);
  });
});
