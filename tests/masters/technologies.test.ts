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
  codes: string[];
}

let admin: TestPanelUser;
let pune: string;
let nashik: string;
beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('ADMIN');
  nashik = await makeCentre({ name: 'Nashik Centre', code: 'NASC', technologies: [] });
  pune = await makeCentre({ name: 'Pune Centre', code: 'PUNC', district: 'PUN', technologies: [] });
});
afterAll(closeDatabase);

const centres = async (by: TestPanelUser = admin) => (await get(by, '/technologies/centres')).body.data as Centre[];
const rowOf = async (id: string) => (await centres()).find((d) => d.centre_id === id);
const set = (id: string, codes: string[], by: TestPanelUser = admin) => put(by, `/technologies/centres/${id}`, { codes });
const add = (id: string, body: object, by: TestPanelUser = admin) => post(by, `/technologies/centres/${id}/technologies`, body);
const technology = async (code: string) => `/masters/TECHNOLOGY/${await optionId('TECHNOLOGY', code)}`;

describe('GET /manage/technologies/centres', () => {
  it('lists the centres that are not deleted, A to Z, with what each offers (nothing = none)', async () => {
    const all = await centres();
    expect(all).toEqual([
      { centre_id: nashik, centre: 'Nashik Centre', centre_code: 'NASC', district: 'Nashik', codes: [], own_codes: [] },
      { centre_id: pune, centre: 'Pune Centre', centre_code: 'PUNC', district: 'Pune', codes: [], own_codes: [] },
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
    /* What they may give a centre: what their centres offer; every technology for a user of every centre. */
    await set(pune, ['T03', 'T01']);
    await set(nashik, ['T02']);
    expect((await get(own, '/technologies/centres')).body.meta).toEqual({ choices: ['T01', 'T03'] });
    expect((await get(admin, '/technologies/centres')).body.meta).toEqual({ choices: null });
    const none = await makePanelUser({ permissions: ['masters.view'] });
    const res = await get(none, '/technologies/centres');
    expect(res.status).toBe(403);
  });
});

describe('PUT /manage/technologies/centres/:centreId', () => {
  it('ticks the selection, in the order of the list; an unticked one stays the centre\'s, unticked', async () => {
    const res = await put(admin, `/technologies/centres/${pune}`, { codes: ['t07', ' T03 '] });
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Saved');
    expect(res.body.data).toEqual({
      centre_id: pune,
      centre: 'Pune Centre',
      centre_code: 'PUNC',
      district: 'Pune',
      codes: ['T03', 'T07'],
      own_codes: ['T03', 'T07'],
    });
    expect(await rowOf(pune)).toEqual(res.body.data);
    expect((await loadProgram()).centreTechnologies()).toEqual({ [pune]: ['T03', 'T07'] });
    expect((await set(pune, ['T05'])).body.data).toMatchObject({ codes: ['T05'], own_codes: ['T03', 'T05', 'T07'] });
    expect((await loadProgram()).technologies(pune).map((o) => o.code)).toEqual(['T05']);
    /* Ticked again: offered again. */
    expect((await set(pune, ['T03', 'T05'])).body.data).toMatchObject({ codes: ['T03', 'T05'], own_codes: ['T03', 'T05', 'T07'] });
    expect((await set(pune, [])).body.data).toMatchObject({ centre_id: pune, codes: [], own_codes: ['T03', 'T05', 'T07'] });
    expect((await loadProgram()).centreTechnologies()).toEqual({});
    expect((await loadProgram()).technologies(pune)).toEqual([]);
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
    await set(nashik, ['T01', 'T03']);
    expect((await set(nashik, ['T01'], editor)).status).toBe(200);
    /* Unticked, it is still theirs: they tick it again. */
    expect((await set(nashik, ['T01', 'T03'], editor)).body.data.codes).toEqual(['T01', 'T03']);
    expect((await set(nashik, ['T01'], editor)).status).toBe(200);
    refused(await set(pune, ['T01'], editor), 404, 'Centre not found');
    expect((await rowOf(pune))!.codes).toEqual([]);
    /* Only technologies their centres offer: not one of another centre. */
    await set(pune, ['T02']);
    expect(issues(await set(nashik, ['T01', 'T02'], editor))).toEqual({
      'body.codes': 'Choose technologies your centres offer, or add a new one with Add technology',
    });
    expect((await set(nashik, [], editor)).body.data.codes).toEqual([]);
    const viewer = await makePanelUser({ permissions: ['technologies.view'] });
    expect((await set(nashik, ['T02'], viewer)).status).toBe(403);
  });

  it('a switched-off one is kept but not offered; a deleted one is gone', async () => {
    await set(pune, ['T03', 'T05']);
    await patch(admin, await technology('T03'), { is_active: false });
    expect(await rowOf(pune)).toMatchObject({ codes: ['T03', 'T05'] });
    expect((await loadProgram()).technologies(pune).map((o) => o.code)).toEqual(['T05']);
    await del(admin, await technology('T05'));
    expect(await rowOf(pune)).toMatchObject({ codes: ['T03'] });
    expect((await loadProgram()).centreTechnologies()).toEqual({});
    expect((await loadProgram()).technologies(pune)).toEqual([]);
  });

  it('decides what a student of the centre may choose', async () => {
    const errors = async (centre: string, technologyCode: string) =>
      (await checkForm(await loadProgram(), await formValues(centre, { technology: technologyCode }), { step: 2 })).errors;
    const login = await makePanelUser({ permissions: ['technologies.edit'] }, { centres: [pune] });
    const { code } = (await add(pune, { name_en: 'Drone Technology' }, login)).body.data as { code: string };
    await set(pune, ['T03', code]);
    const notOffered = [{ field: 'body.technology', message: 'Technology is not offered at the selected centre' }];
    expect(await errors(pune, 'T05')).toEqual(notOffered);
    expect(await errors(pune, code)).toEqual([]);
    /* A centre that offers none: no technology at all. */
    expect(await errors(nashik, 'T05')).toEqual(notOffered);
    expect(await errors(nashik, 'T14')).toEqual([{ field: 'body.technology', message: 'Select a valid Technology' }]);
    await patch(admin, await technology('T03'), { is_active: false });
    await patch(admin, await technology(code), { is_active: false });
    expect(await errors(pune, 'T05')).toEqual(notOffered);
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

describe('POST /manage/technologies/centres/:centreId/technologies', () => {
  /* A centre's own login (its auditor): only they add technologies. */
  const loginOf = (centre: string) =>
    makePanelUser({ permissions: ['technologies.view', 'technologies.edit'] }, { centres: [centre] });

  it('adds a new technology of the master to the centre, with the next T number', async () => {
    const res = await add(pune, { name_en: '  Drone Technology ', name_mr: 'ड्रोन तंत्रज्ञान' }, await loginOf(pune));
    expect(res.status).toBe(201);
    expect(res.body.message).toBe('Added');
    const { code } = res.body.data as { code: string };
    expect(code).toMatch(/^T\d{2}$/);
    expect(res.body.data).toEqual({ centre: { ...(await rowOf(pune)), codes: [code] }, code, new: true });
    expect((await loadProgram()).technologies(pune).map((o) => [o.code, o.nameEn, o.nameMr])).toEqual([
      [code, 'Drone Technology', 'ड्रोन तंत्रज्ञान'],
    ]);
    expect((await rowOf(nashik))!.codes).toEqual([]);
    expect(await audits('edp.master.centre_technology_add')).toMatchObject([{ resource_id: pune, details: { code, new: true } }]);
  });

  it('another centre may have one of the same name, its own; one centre never two of the same name', async () => {
    const [atPune, atNashik] = [await loginOf(pune), await loginOf(nashik)];
    const first = (await add(pune, { name_en: 'Drone Technology' }, atPune)).body.data.code as string;
    const second = await add(nashik, { name_en: 'drone technology' }, atNashik);
    expect(second.status).toBe(201);
    const code = second.body.data.code as string;
    expect(code).not.toBe(first);
    expect([(await rowOf(pune))!.codes, (await rowOf(nashik))!.codes]).toEqual([[first], [code]]);
    /* Each centre's own: switching off Nashik's leaves Pune's offered. */
    await patch(admin, await technology(code), { is_active: false });
    expect((await loadProgram()).technologies(pune).map((o) => o.code)).toEqual([first]);
    expect((await loadProgram()).technologies(nashik)).toEqual([]);

    refused(
      await add(pune, { name_en: 'DRONE TECHNOLOGY' }, atPune),
      409,
      'Pune Centre already has a technology named "Drone Technology".',
    );
    /* Also when the centre's one is switched off. */
    refused(
      await add(nashik, { name_en: 'Drone Technology' }, atNashik),
      409,
      'Nashik Centre already has a technology named "drone technology".',
    );
    expect(issues(await add(pune, {}, atPune))).toEqual({ 'body.name_en': 'Name is required' });
  });

  it("a centre's login adds to its own centres, the Super Admin to the centre chosen; never to the master list on its own", async () => {
    const auditor = await loginOf(nashik);
    expect((await add(nashik, { name_en: 'Robotics' }, auditor)).status).toBe(201);
    refused(await add(pune, { name_en: 'Robotics' }, auditor), 404, 'Centre not found');
    const viewer = await makePanelUser({ permissions: ['technologies.view'] }, { centres: [nashik] });
    expect((await add(nashik, { name_en: 'IoT' }, viewer)).status).toBe(403);
    /* The Super Admin: to the centre chosen, a new one of its own; the same name twice in that centre is refused. */
    const byAdmin = await add(pune, { name_en: 'Robotics' }, admin);
    expect(byAdmin.status).toBe(201);
    expect(byAdmin.body.data.centre.codes).toContain(byAdmin.body.data.code);
    refused(await add(pune, { name_en: 'ROBOTICS' }, admin), 409, 'Pune Centre already has a technology named "Robotics".');
    refused(await add(NOBODY, { name_en: 'IoT' }, admin), 404, 'Centre not found');
    refused(
      await post(admin, '/masters/TECHNOLOGY', { name_en: 'IoT' }),
      409,
      'A technology is added to a centre: Masters → Technologies, Add technology, choose the centre first.',
    );
  });
});

describe('a centre never has two technologies of the same name', () => {
  it('when its list is saved, or when one of its technologies is renamed; two centres may', async () => {
    const [atPune, atNashik] = [
      await makePanelUser({ permissions: ['technologies.view', 'technologies.edit'] }, { centres: [pune] }),
      await makePanelUser({ permissions: ['technologies.view', 'technologies.edit'] }, { centres: [nashik] }),
    ];
    const a = (await add(pune, { name_en: 'Drone Technology' }, atPune)).body.data.code as string;
    const b = (await add(nashik, { name_en: 'Drone Technology' }, atNashik)).body.data.code as string;
    expect(issues(await set(pune, [a, b]))).toEqual({
      'body.codes': 'A centre cannot have two technologies named "Drone Technology": choose one of them',
    });
    const c = (await add(pune, { name_en: 'Robotics' }, atPune)).body.data.code as string;
    refused(
      await patch(admin, await technology(c), { name_en: 'drone technology' }),
      409,
      'Pune Centre already has a technology named "drone technology".',
    );
    /* Nashik has no Robotics: its Drone Technology may be renamed to it. */
    expect((await patch(admin, await technology(b), { name_en: 'Robotics' })).status).toBe(200);
  });
});
