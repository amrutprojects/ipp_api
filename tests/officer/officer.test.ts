import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { one, pool, rows } from '../../src/db/pool';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { districtId, makeApplication, makeBatch, makeCentre, makePanelUser, type TestPanelUser } from '../helpers/factory';
import { get, post, put } from '../panel/helpers';
import { CHAIN_EMPTY } from '../../src/modules/officer/officer.service';

/* The officers' approval chain in IPP (docs/OFFICER_APPROVALS.md), with Sarthi's rules. */
let admin: TestPanelUser;
let centre: string;
let batch: string;
let divisionOfficer: TestPanelUser;
let coep: TestPanelUser;
let headOfficer: TestPanelUser;
let auditor: TestPanelUser;

beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('ADMIN', { name: 'Super' });
  centre = await makeCentre();
  batch = await makeBatch({ centre, by: admin });
  divisionOfficer = await makePanelUser({ permissions: ['officer.view', 'officer.division'] }, { name: 'DO One' });
  coep = await makePanelUser({ permissions: ['officer.view', 'officer.coep'] }, { name: 'COEP One' });
  headOfficer = await makePanelUser({ permissions: ['officer.view', 'officer.head_office'] }, { name: 'HO One' });
  auditor = await makePanelUser({ permissions: ['batches.view', 'final_approved.view'] }, { name: 'Centre Auditor', centres: [centre] });
  await pool.query(`INSERT INTO panel_user_districts (user_id, district_id) VALUES ($1, $2)`, [divisionOfficer.id, await districtId()]);
});
afterAll(closeDatabase);

const inBatch = async () => (await makeApplication('DIVISION', { centre, by: admin, batch })).applicationId;
const stageOf = async (id: string) => (await one<{ s: string | null }>(`SELECT approval_stage AS s FROM applications WHERE id = $1`, [id]))!.s;
const BASE = '/manage/officer';

describe('who sees what', () => {
  it('the Divisional Officer of the district decides; COEP does not see it yet', async () => {
    const id = await inBatch();
    const mine = await get(`${BASE}/applications?view=TO_DECIDE`, divisionOfficer.token);
    expect(mine.status).toBe(200);
    expect(mine.body.data.map((a: { id: string }) => a.id)).toEqual([id]);
    expect(mine.body.data[0]).toMatchObject({ stage: 'DIVISION', canDecide: true, lastEvent: { event: 'RECEIVED' } });
    const theirs = await get(`${BASE}/applications?view=ALL`, coep.token);
    expect(theirs.body.data).toEqual([]);
    expect((await get(`${BASE}/applications/${id}`, coep.token)).status).toBe(404);
  });

  it('a Divisional Officer of another district sees nothing', async () => {
    await inBatch();
    const other = await makePanelUser({ permissions: ['officer.view', 'officer.division'] });
    expect((await get(`${BASE}/applications?view=ALL`, other.token)).body.data).toEqual([]);
  });

  it('the centre filter lists every active centre, also one without a batch yet', async () => {
    const fresh = await makeCentre({ name: 'Aaa New Centre', code: 'NEW-01' });
    await makeCentre({ name: 'Off Centre', code: 'OFF-01', active: false });
    for (const officer of [divisionOfficer, coep, headOfficer]) {
      const res = await get(`${BASE}/centres`, officer.token);
      expect(res.status).toBe(200);
      const codes = res.body.data.map((c: { code: string }) => c.code);
      expect(codes[0]).toBe('NEW-01');
      expect(codes).toContain((await one<{ code: string }>(`SELECT code FROM centres WHERE id = $1`, [centre]))!.code);
      expect(codes).not.toContain('OFF-01');
    }
    expect(fresh).toBeTruthy();
  });

  it('a user without an officer permission is refused', async () => {
    expect((await get(`${BASE}/summary`, auditor.token)).status).toBe(403);
  });
});

describe('deciding', () => {
  it('approves along the chain to the final approval and tells the centre', async () => {
    const id = await inBatch();
    expect((await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {})).status).toBe(200);
    expect(await stageOf(id)).toBe('COEP');
    expect((await post(`${BASE}/applications/${id}/approve`, coep.token, {})).body.data.stage).toBe('HEAD_OFFICE');
    const done = await post(`${BASE}/applications/${id}/approve`, headOfficer.token, {});
    expect(done.body.data).toMatchObject({ stage: 'APPROVED' });
    expect(done.body.data.history.map((e: { event: string }) => e.event)).toEqual(['APPROVED', 'APPROVED', 'APPROVED', 'RECEIVED']);
    const events = await rows<{ actor_kind: string; actor_role: string; panel_user_id: string }>(
      `SELECT actor_kind, actor_role, panel_user_id FROM approval_events WHERE application_id = $1 AND actor_role IS NOT NULL ORDER BY seq`,
      [id],
    );
    expect(events.map((e) => e.actor_role)).toEqual(['Divisional Officer', 'COEP', 'Head Officer']);
    expect(events.every((e) => e.actor_kind === 'PANEL')).toBe(true);

    const bell = await get('/manage/notifications', auditor.token);
    expect(bell.status).toBe(200);
    expect(bell.body.meta.unread).toBe(1);
    expect(bell.body.data[0]).toMatchObject({ kind: 'FINAL_APPROVED', read: false, batch: { id: batch } });
    expect(bell.body.data[0].body).toContain('Head Office');
    expect((await post('/manage/notifications/read', auditor.token, {})).body.data).toEqual({ unread: 0 });
  });

  it('a rejection needs a reason and goes one level back; the second approval needs one too', async () => {
    const id = await inBatch();
    await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {});
    expect((await post(`${BASE}/applications/${id}/reject`, coep.token, {})).status).toBe(422);
    expect((await post(`${BASE}/applications/${id}/reject`, coep.token, { reason: 'Photo blurred' })).body.data.stage).toBe('DIVISION');
    expect((await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {})).status).toBe(422);
    expect((await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, { reason: 'Checked again' })).status).toBe(200);
  });

  it('the Divisional Officer rejecting sends it back to the Auditor', async () => {
    const id = await inBatch();
    await post(`${BASE}/applications/${id}/reject`, divisionOfficer.token, { reason: 'Wrong district' });
    const p = await one<{ approval_stage: string | null; approved_at: Date | null; batch_id: string }>(
      `SELECT approval_stage, approved_at, batch_id FROM applications WHERE id = $1`,
      [id],
    );
    expect(p).toMatchObject({ approval_stage: null, approved_at: null, batch_id: batch });
  });

  it('not yours to decide: 409; the next officer decides in IPP', async () => {
    const id = await inBatch();
    await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {});
    expect((await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {})).body.error.code).toBe('NOT_YOURS_TO_DECIDE');
    const res = await post(`${BASE}/applications/${id}/approve`, coep.token, {});
    expect(res.status).toBe(200);
  });

  it('approves a whole batch at once', async () => {
    const a = await inBatch();
    const b = await inBatch();
    const res = await post(`${BASE}/batches/${batch}/approve`, divisionOfficer.token, {});
    expect(res.body.data.approved).toBe(2);
    expect([await stageOf(a), await stageOf(b)]).toEqual(['COEP', 'COEP']);
  });
});

describe('the approval chain', () => {
  it('only the Super Admin switches levels; waiting forms move on, and new batches skip the level', async () => {
    const id = await inBatch();
    expect((await put(`${BASE}/chain`, divisionOfficer.token, { division: false })).status).toBe(403);
    const res = await put(`${BASE}/chain`, admin.token, { division: false });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ division: false, coep: true, headOffice: true, moved: 1 });
    expect(await stageOf(id)).toBe('COEP');
    const moved = await one<{ action: string; actor_role: string }>(
      `SELECT action, actor_role FROM approval_events WHERE application_id = $1 ORDER BY seq DESC LIMIT 1`,
      [id],
    );
    expect(moved).toEqual({ action: 'MOVE', actor_role: 'Super Admin' });
    /* COEP rejecting now sends it straight back to the Auditor. */
    const back = await post(`${BASE}/applications/${id}`.concat('/reject'), coep.token, { reason: 'Not eligible' });
    expect(back.body.data.stage).toBe('AUDITOR');
  });

  it('COEP and Head Office off: the Divisional Officer’s approval is the final one', async () => {
    const id = await inBatch();
    await put(`${BASE}/chain`, admin.token, { coep: false, headOffice: false });
    expect((await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {})).body.data.stage).toBe('APPROVED');
    expect((await get('/manage/notifications', auditor.token)).body.data[0].body).toContain('finally approved by Divisional Officer');
  });

  it('any two levels can be off, never all three (CHAIN_EMPTY); nothing is saved then', async () => {
    for (const change of [{ division: false, coep: false }, { coep: true, headOffice: false }])
      expect((await put(`${BASE}/chain`, admin.token, change)).status).toBe(200);
    const refused = await put(`${BASE}/chain`, admin.token, { coep: false });
    expect([refused.status, refused.body.error.code, refused.body.message]).toEqual([409, 'CHAIN_EMPTY', CHAIN_EMPTY]);
    expect((await get(`${BASE}/chain`, admin.token)).body.data).toMatchObject({ division: false, coep: true, headOffice: false });
  });

  it('Head Office back on takes the forms left with the Super Admin', async () => {
    const id = await inBatch();
    await put(`${BASE}/chain`, admin.token, { headOffice: false });
    await pool.query(`UPDATE applications SET approval_stage = 'ADMIN' WHERE id = $1`, [id]);
    expect((await post(`${BASE}/applications/${id}/approve`, headOfficer.token, {})).status).toBe(409);
    expect((await put(`${BASE}/head-office`, admin.token, { enabled: true })).body.data).toMatchObject({ enabled: true, moved: 1 });
    expect(await stageOf(id)).toBe('HEAD_OFFICE');
  });
});

describe('what the centre sees as final approved', () => {
  /* The centre's bell and its batch: unread notifications, and the batch's final approved count and readiness. */
  const centreSees = async () => {
    const bell = await get('/manage/notifications', auditor.token);
    const b = (await get(`/manage/batches/${batch}`, auditor.token)).body.data;
    return {
      unread: bell.body.meta.unread,
      by: bell.body.data[0]?.body ?? null,
      finalApproved: b.stages.APPROVED,
      ready: b.run.ready,
    };
  };
  const nothingFinal = { unread: 0, by: null, finalApproved: 0, ready: false };

  it('Head Office on: only the Head Office’s approval is final; the Divisional Officer’s and COEP’s are not, and the Super Admin cannot give it', async () => {
    const id = await inBatch();
    await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {});
    expect(await centreSees()).toEqual(nothingFinal);
    await post(`${BASE}/applications/${id}/approve`, coep.token, {});
    expect(await stageOf(id)).toBe('HEAD_OFFICE');
    expect(await centreSees()).toEqual(nothingFinal);

    /* The Super Admin decides only at their own level, which is off while the Head Office is on. */
    expect((await post(`${BASE}/applications/${id}/approve`, admin.token, {})).status).toBe(409);
    expect(await stageOf(id)).toBe('HEAD_OFFICE');
    expect(await centreSees()).toEqual(nothingFinal);

    await post(`${BASE}/applications/${id}/approve`, headOfficer.token, {});
    expect(await centreSees()).toEqual({
      unread: 1,
      by: expect.stringContaining('finally approved by Head Office'),
      finalApproved: 1,
      ready: true,
    });
  });

  it('Head Office off: the COEP’s approval is final; the Head Officer and the Super Admin cannot decide', async () => {
    await put(`${BASE}/chain`, admin.token, { headOffice: false });
    const id = await inBatch();
    await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {});
    expect(await centreSees()).toEqual(nothingFinal);
    /* The Head Officer does not even see it: it has not reached their level. */
    expect((await post(`${BASE}/applications/${id}/approve`, headOfficer.token, {})).status).toBe(404);
    expect((await post(`${BASE}/applications/${id}/approve`, admin.token, {})).status).toBe(409);
    expect(await centreSees()).toEqual(nothingFinal);

    expect((await post(`${BASE}/applications/${id}/approve`, coep.token, {})).body.data.stage).toBe('APPROVED');
    expect(await centreSees()).toEqual({
      unread: 1,
      by: expect.stringContaining('finally approved by COEP'),
      finalApproved: 1,
      ready: true,
    });
  });

  it('Head Office switched off: the forms waiting with it are final approved at once, and the centre is told', async () => {
    const id = await inBatch();
    await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {});
    await post(`${BASE}/applications/${id}/approve`, coep.token, {});
    expect(await stageOf(id)).toBe('HEAD_OFFICE');
    expect((await put(`${BASE}/chain`, admin.token, { headOffice: false })).body.data).toMatchObject({ headOffice: false, moved: 1 });
    expect(await stageOf(id)).toBe('APPROVED');
    const moved = await one<{ action: string; from_stage: string; to_stage: string }>(
      `SELECT action, from_stage, to_stage FROM approval_events WHERE application_id = $1 ORDER BY seq DESC LIMIT 1`,
      [id],
    );
    expect(moved).toEqual({ action: 'MOVE', from_stage: 'HEAD_OFFICE', to_stage: 'APPROVED' });
    expect(await centreSees()).toEqual({
      unread: 1,
      by: expect.stringContaining('finally approved by COEP'),
      finalApproved: 1,
      ready: true,
    });
  });

  it('a form no officer approved is never final approved by a switch: it goes to the new final level to decide', async () => {
    const id = await inBatch();
    /* Moved to COEP past the Divisional Officer (off), then COEP and Head Office off with the Divisional Officer on again. */
    await put(`${BASE}/chain`, admin.token, { division: false });
    expect(await stageOf(id)).toBe('COEP');
    await put(`${BASE}/chain`, admin.token, { division: true, coep: false, headOffice: false });
    expect(await stageOf(id)).toBe('DIVISION');
    expect(await centreSees()).toEqual(nothingFinal);
    expect((await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {})).body.data.stage).toBe('APPROVED');
  });

  it('a level switched off before the last moves its forms on, not to the final approval', async () => {
    const id = await inBatch();
    await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {});
    await put(`${BASE}/chain`, admin.token, { coep: false });
    expect(await stageOf(id)).toBe('HEAD_OFFICE');
    expect(await centreSees()).toEqual(nothingFinal);
  });
});

describe('officers and their districts', () => {
  it('lists the Divisional Officers and replaces their districts', async () => {
    const list = await get(`${BASE}/officers`, admin.token);
    expect(list.body.data.officers.map((o: { name: string }) => o.name)).toEqual(['DO One']);
    const pune = await districtId('PUN').catch(() => null);
    const res = await put(`${BASE}/officers/${divisionOfficer.id}/districts`, admin.token, { districtIds: pune ? [pune] : [] });
    expect(res.status).toBe(200);
    expect((await put(`${BASE}/officers/${coep.id}/districts`, admin.token, { districtIds: [] })).status).toBe(409);
  });
});
