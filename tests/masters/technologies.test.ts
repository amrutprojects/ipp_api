import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../../src/db/pool';
import { checkForm } from '../../src/program/form';
import { loadProgram } from '../../src/program/masters';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { formValues, makeCentre, makePanelUser, optionId, type TestPanelUser } from '../helpers/factory';
import { audits, del, get, issues, NOBODY, patch, post, put, refused } from './helpers';

interface Centre {
  centre_id: string;
  centre: string;
  centre_code: string;
  district: string;
  all: boolean;
  codes: string[];
}

let admin: TestPanelUser;
let pune: string;
let nashik: string;
beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('ADMIN');
  nashik = await makeCentre({ name: 'Nashik Centre', code: 'NASC' });
  pune = await makeCentre({ name: 'Pune Centre', code: 'PUNC', district: 'PUN' });
});
afterAll(closeDatabase);

const centres = async (by: TestPanelUser = admin) => (await get(by, '/technologies/centres')).body.data as Centre[];
const rowOf = async (id: string) => (await centres()).find((d) => d.centre_id === id);
const set = (id: string, codes: string[], by: TestPanelUser = admin) => put(by, `/technologies/centres/${id}`, { codes });
const technology = async (code: string) => `/masters/TECHNOLOGY/${await optionId('TECHNOLOGY', code)}`;

describe('GET /manage/technologies/centres', () => {
  it('lists the centres that are not deleted, A to Z; nothing selected = all', async () => {
    const all = await centres();
    expect(all).toEqual([
      { centre_id: nashik, centre: 'Nashik Centre', centre_code: 'NASC', district: 'Nashik', all: true, codes: [] },
      { centre_id: pune, centre: 'Pune Centre', centre_code: 'PUNC', district: 'Pune', all: true, codes: [] },
    ]);
    /* A switched-off centre is still listed; a deleted one is not. */
    await patch(admin, `/centres/${pune}`, { is_active: false });
    expect(await rowOf(pune)).toBeDefined();
    await del(admin, `/centres/${pune}`);
    expect(await rowOf(pune)).toBeUndefined();
  });

  it("lists only the user's centres, and needs technologies.view", async () => {
    const own = await makePanelUser({ permissions: ['technologies.view'] }, { centres: [pune] });
    expect((await centres(own)).map((c) => c.centre_id)).toEqual([pune]);
    const none = await makePanelUser({ permissions: ['masters.view'] });
    const res = await get(none, '/technologies/centres');
    expect(res.status).toBe(403);
  });
});

describe('PUT /manage/technologies/centres/:centreId', () => {
  it('replaces the selection, in the order of the list', async () => {
    const res = await put(admin, `/technologies/centres/${pune}`, { codes: ['t07', ' T03 '] });
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Saved');
    expect(res.body.data).toEqual({
      centre_id: pune,
      centre: 'Pune Centre',
      centre_code: 'PUNC',
      district: 'Pune',
      all: false,
      codes: ['T03', 'T07'],
    });
    expect(await rowOf(pune)).toEqual(res.body.data);
    expect((await loadProgram()).centreTechnologies()).toEqual({ [pune]: ['T03', 'T07'] });
    expect((await set(pune, ['T05'])).body.data.codes).toEqual(['T05']);
    expect((await set(pune, [])).body.data).toMatchObject({ centre_id: pune, all: true, codes: [] });
    expect((await loadProgram()).centreTechnologies()).toEqual({});
    /* Also of a centre that is switched off. */
    await patch(admin, `/centres/${pune}`, { is_active: false });
    expect((await set(pune, ['T01'])).body.data).toMatchObject({ centre_id: pune, codes: ['T01'] });
  });

  it('takes technologies of the list only, each once', async () => {
    await set(pune, ['T01']);
    const bad = async (body: object) => issues(await put(admin, `/technologies/centres/${pune}`, body));
    expect(await bad({ codes: ['T01', 'T99'] })).toEqual({ 'body.codes': 'Choose technologies of the Technology master only' });
    expect(await bad({ codes: ['T01', 't01'] })).toEqual({ 'body.codes': 'Each technology may be listed only once' });
    expect(await bad({ codes: Array.from({ length: 201 }, (_x, i) => `T${i + 100}`) })).toEqual({
      'body.codes': 'At most 200 technologies',
    });
    expect(await bad({})).toEqual({ 'body.codes': 'codes is required' });
    expect(await bad({ codes: 'T01' })).toEqual({ 'body.codes': 'codes must be a list' });
    await del(admin, await technology('T02'));
    expect(await bad({ codes: ['T02'] })).toEqual({ 'body.codes': 'Choose technologies of the Technology master only' });
    expect((await rowOf(pune))!.codes).toEqual(['T01']);
    /* A switched-off one may be kept. */
    await patch(admin, await technology('T04'), { is_active: false });
    expect((await set(pune, ['T01', 'T04'])).body.data.codes).toEqual(['T01', 'T04']);
  });

  it('knows no deleted or unknown centre', async () => {
    await del(admin, `/centres/${pune}`);
    refused(await set(pune, []), 404, 'Centre not found');
    refused(await set(NOBODY, []), 404, 'Centre not found');
  });

  it("changes only the user's centres (another is not found), with technologies.edit", async () => {
    const editor = await makePanelUser({ permissions: ['technologies.view', 'technologies.edit'] }, { centres: [nashik] });
    expect((await set(nashik, ['T01'], editor)).status).toBe(200);
    refused(await set(pune, ['T01'], editor), 404, 'Centre not found');
    expect((await rowOf(pune))!.codes).toEqual([]);
    const viewer = await makePanelUser({ permissions: ['technologies.view'] });
    expect((await set(nashik, ['T02'], viewer)).status).toBe(403);
  });

  it('none of the selected ones active any more is the same as none selected; a deleted one is gone', async () => {
    await set(pune, ['T03', 'T05']);
    await patch(admin, await technology('T03'), { is_active: false });
    expect(await rowOf(pune)).toMatchObject({ all: false, codes: ['T03', 'T05'] });
    await del(admin, await technology('T05'));
    expect(await rowOf(pune)).toMatchObject({ all: true, codes: ['T03'] });
    expect((await loadProgram()).centreTechnologies()).toEqual({});
    /* A new one of the same name is another technology: it is not selected. */
    await post(admin, '/masters/TECHNOLOGY', { name_en: 'IT Infrastructure & Smart Technologies' });
    expect(await rowOf(pune)).toMatchObject({ all: true, codes: ['T03'] });
  });

  it('decides what a student of the centre may choose', async () => {
    const errors = async (centre: string, technologyCode: string) =>
      (await checkForm(await loadProgram(), await formValues(centre, { technology: technologyCode }), { step: 2 })).errors;
    const { code } = (await post(admin, '/masters/TECHNOLOGY', { name_en: 'Drone Technology' })).body.data as { code: string };
    await set(pune, ['T03', code]);
    const notOffered = [{ field: 'body.technology', message: 'Technology is not offered at the selected centre' }];
    expect(await errors(pune, 'T05')).toEqual(notOffered);
    expect(await errors(pune, code)).toEqual([]);
    expect(await errors(nashik, 'T05')).toEqual([]);
    expect(await errors(nashik, 'T14')).toEqual([{ field: 'body.technology', message: 'Select a valid Technology' }]);
    await patch(admin, await technology('T03'), { is_active: false });
    await patch(admin, await technology(code), { is_active: false });
    expect(await errors(pune, 'T05')).toEqual([]);
  });

  it('is recorded with how many were selected; a refused one is not', async () => {
    await set(pune, ['T01', 'T02']);
    await set(pune, ['T99']);
    expect(await audits('edp.master.centre_technologies')).toEqual([
      {
        action: 'edp.master.centre_technologies',
        resource: 'centre',
        resource_id: pune,
        actor_kind: 'PANEL',
        actor_id: admin.id,
        details: { count: 2 },
      },
    ]);
    expect((await pool.query('SELECT 1 FROM centre_technologies WHERE centre_id = $1', [pune])).rowCount).toBe(2);
  });
});
