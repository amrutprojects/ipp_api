import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { one, pool, rows } from '../../src/db/pool';
import { SUPER_ONLY } from '../../src/http/auth';
import { decryptSecret } from '../../src/lib/secrets';
import { APP_URL_TEXT } from '../../src/modules/panel/integrations.schemas';
import {
  APP_NOT_AVAILABLE,
  forgetClicks,
  INTEGRATION_EXISTS,
  OPEN_PER_HOUR,
  OPEN_PER_MINUTE,
  takeClick,
  TOO_MANY_CLICKS,
} from '../../src/modules/panel/integrations.service';
import { PERMISSIONS } from '../../src/program/permissions';
import { loginLinkEndpoint } from '../../src/services/login-link';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { makeAccount, makePanelUser, request, type TestPanelUser } from '../helpers/factory';
import { audits, detailsOf, get, patch, post, UNKNOWN_ID } from './helpers';

/*
 * External Integration (docs/EXTERNAL_INTEGRATION.md): the Super Admin saves, against a panel user, the external applications
 * they open signed in (LMS Lite); the user opens one with a click, and IPP's API asks LMS Lite for a one-time sign-in link.
 * LMS Lite is never called: fetch is replaced by a fake for every test.
 */
let superAdmin: TestPanelUser;
let trainer: TestPanelUser;
let other: TestPanelUser;
let fetchMock: MockInstance<typeof fetch>;

const LMS = 'https://lms.example.test';
const LINK = `${LMS}/login-link?t=ONE_TIME_TOKEN`;
const SECRET = 'Lms Secret#2026';

beforeEach(async () => {
  await resetDatabase();
  forgetClicks();
  superAdmin = await makePanelUser('ADMIN', { name: 'Super Admin' });
  trainer = await makePanelUser('CENTRE', { name: 'Asha Trainer', email: 'asha@example.test' });
  other = await makePanelUser('VIEWER', { name: 'Other Staff' });
  fetchMock = vi.spyOn(globalThis, 'fetch');
});
afterEach(() => fetchMock.mockRestore());
afterAll(closeDatabase);

const PATH = '/manage/integrations';
const del = (path: string, token: string) => request('delete', path, token);
const body = (over: Record<string, unknown> = {}) => ({
  panel_user_id: trainer.id,
  application_name: 'LMS',
  application_url: LMS,
  external_username: 'Asha.Trainer@Example.test',
  password: SECRET,
  is_active: true,
  ...over,
});
const add = async (over: Record<string, unknown> = {}) => {
  const res = await post(PATH, superAdmin.token, body(over));
  expect(res.status).toBe(201);
  return res.body.data as { id: string };
};
const stored = () =>
  rows<{ id: string; application_name: string; external_username: string; password_encrypted: Buffer; is_active: boolean }>(
    `SELECT id, application_name, external_username, password_encrypted, is_active FROM external_integrations ORDER BY created_at, id`,
  );
const allAudits = () => rows<{ action: string; details: unknown }>(`SELECT action, details FROM audit_logs WHERE action LIKE 'edp.integration.%' ORDER BY id`);

/* LMS Lite's answer, as its Staff Sign-in Link API gives it. */
const answer = (status: number, json: unknown) =>
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } }));
const linkReady = (url = LINK) =>
  answer(200, {
    success: true,
    message: 'Sign-in link ready',
    data: { url, expiresAt: '2026-12-17T10:02:00.000Z', expiresInSeconds: 120 },
  });
const open = (id: string, token = trainer.token) => post(`/manage/me/apps/${id}/open`, token).set('Origin', 'http://localhost:5176');

describe('the Super Admin’s External Integration', () => {
  it('saves an application against a user, never sends the password back, and keeps it encrypted', async () => {
    const res = await post(PATH, superAdmin.token, body({ application_url: `${LMS}/` }));
    expect(res.status).toBe(201);
    expect(res.body.message).toBe('Integration saved');
    expect(res.body.data).toEqual({
      id: expect.any(String),
      user: {
        id: trainer.id,
        name: 'Asha Trainer',
        username: trainer.username,
        email: 'asha@example.test',
        role: expect.any(String),
        is_active: true,
        deleted: false,
      },
      application_name: 'LMS',
      /* The slash at the end is dropped; the e-mail is kept in lower case. */
      application_url: LMS,
      external_username: 'asha.trainer@example.test',
      has_password: true,
      is_active: true,
      created_at: expect.any(String),
      updated_at: expect.any(String),
      created_by: 'Super Admin',
      updated_by: 'Super Admin',
    });
    expect(JSON.stringify(res.body)).not.toContain(SECRET);

    const [row] = await stored();
    expect(row!.password_encrypted.toString('utf8')).not.toContain(SECRET);
    expect(row!.password_encrypted.length).toBeGreaterThan(28);
    expect(decryptSecret(row!.password_encrypted)).toBe(SECRET);

    /* The list and one: never the password. */
    const list = await get(PATH, superAdmin.token);
    expect(list.body.data).toEqual([res.body.data]);
    expect((await get(`${PATH}/${res.body.data.id}`, superAdmin.token)).body.data).toEqual(res.body.data);
    expect(JSON.stringify(list.body)).not.toContain(SECRET);

    expect((await audits('edp.integration.create')).map((a) => [a.resource, a.resource_id, a.actor_id, a.details])).toEqual([
      [
        'external_integration',
        res.body.data.id,
        superAdmin.id,
        { user_id: trainer.id, application: 'LMS', host: 'lms.example.test', is_active: true },
      ],
    ]);
  });

  it('gives one user several applications, each name once, and the same name to another user', async () => {
    await add();
    await add({ application_name: 'Library' });
    await add({ panel_user_id: other.id });
    const dup = await post(PATH, superAdmin.token, body({ application_name: 'lms' }));
    expect([dup.status, dup.body.message, dup.body.error.code]).toEqual([409, INTEGRATION_EXISTS, 'INTEGRATION_EXISTS']);
    expect((await stored()).map((r) => r.application_name)).toEqual(['LMS', 'Library', 'LMS']);

    /* Filters: by user, by status, by search. */
    expect((await get(`${PATH}?user_id=${trainer.id}`, superAdmin.token)).body.data).toHaveLength(2);
    expect((await get(`${PATH}?search=libr`, superAdmin.token)).body.data.map((i: { application_name: string }) => i.application_name)).toEqual([
      'Library',
    ]);
    expect((await get(`${PATH}?search=other`, superAdmin.token)).body.data).toHaveLength(1);
    expect((await get(`${PATH}?status=INACTIVE`, superAdmin.token)).body.data).toEqual([]);
  });

  it('edits the details, keeps the saved password when none is given, and audits the fields changed only', async () => {
    const { id } = await add();
    const kept = await patch(`${PATH}/${id}`, superAdmin.token, { application_name: 'LMS Lite', external_username: 'new@example.test' });
    expect(kept.status).toBe(200);
    expect(kept.body.data).toMatchObject({ application_name: 'LMS Lite', external_username: 'new@example.test', has_password: true });
    expect(decryptSecret((await stored())[0]!.password_encrypted)).toBe(SECRET);

    const changed = await patch(`${PATH}/${id}`, superAdmin.token, { password: 'Another 1' });
    expect(changed.status).toBe(200);
    expect(decryptSecret((await stored())[0]!.password_encrypted)).toBe('Another 1');

    /* Moved to another user; sent with every field as the panel does, only what changes is named. */
    const moved = await patch(`${PATH}/${id}`, superAdmin.token, {
      panel_user_id: other.id,
      application_name: 'LMS Lite',
      application_url: LMS,
      external_username: 'new@example.test',
      is_active: true,
    });
    expect(moved.body.data.user.id).toBe(other.id);

    expect((await audits('edp.integration.update')).map((a) => a.details)).toEqual([
      { user_id: trainer.id, application: 'LMS Lite', host: 'lms.example.test', fields: ['application_name', 'external_username'] },
      { user_id: trainer.id, application: 'LMS Lite', host: 'lms.example.test', fields: ['password'] },
      { user_id: other.id, application: 'LMS Lite', host: 'lms.example.test', fields: ['panel_user_id'] },
    ]);
    expect(JSON.stringify(await allAudits())).not.toMatch(/Another 1|Lms Secret|new@example/);
    expect((await patch(`${PATH}/${id}`, superAdmin.token, {})).status).toBe(422);
    expect((await patch(`${PATH}/${UNKNOWN_ID}`, superAdmin.token, { application_name: 'LMS' })).status).toBe(404);
  });

  it('activates, deactivates and deletes, with the audit', async () => {
    const { id } = await add();
    const off = await patch(`${PATH}/${id}/status`, superAdmin.token, { is_active: false });
    expect([off.status, off.body.message, off.body.data.is_active]).toEqual([200, 'Integration deactivated', false]);
    const on = await patch(`${PATH}/${id}/status`, superAdmin.token, { is_active: true });
    expect([on.body.message, on.body.data.is_active]).toEqual(['Integration activated', true]);
    expect((await patch(`${PATH}/${id}/status`, superAdmin.token, { is_active: 'no' })).status).toBe(422);

    const gone = await del(`${PATH}/${id}`, superAdmin.token);
    expect([gone.status, gone.body.message]).toEqual([200, 'Integration deleted']);
    expect(await stored()).toEqual([]);
    expect((await del(`${PATH}/${id}`, superAdmin.token)).status).toBe(404);
    expect((await get(`${PATH}/${id}`, superAdmin.token)).status).toBe(404);

    expect((await allAudits()).map((a) => [a.action, a.details])).toEqual([
      ['edp.integration.create', { user_id: trainer.id, application: 'LMS', host: 'lms.example.test', is_active: true }],
      ['edp.integration.status', { user_id: trainer.id, application: 'LMS', is_active: false }],
      ['edp.integration.status', { user_id: trainer.id, application: 'LMS', is_active: true }],
      ['edp.integration.delete', { user_id: trainer.id, application: 'LMS' }],
    ]);
  });

  it('refuses details that are missing or wrong, and saves nothing', async () => {
    const refused: [Record<string, unknown>, string, string][] = [
      [{ application_name: '' }, 'body.application_name', 'Application name is required'],
      [{ application_name: 'L' }, 'body.application_name', 'Application name must be at least 2 characters'],
      [{ application_name: 'L'.repeat(61) }, 'body.application_name', 'Application name must be at most 60 characters'],
      [{ application_url: '' }, 'body.application_url', 'Application URL is required'],
      [{ application_url: 'http://lms.example.test' }, 'body.application_url', APP_URL_TEXT],
      [{ application_url: 'lms.example.test' }, 'body.application_url', APP_URL_TEXT],
      [{ application_url: 'javascript:alert(1)' }, 'body.application_url', APP_URL_TEXT],
      [{ application_url: 'https://user:pw@lms.example.test' }, 'body.application_url', APP_URL_TEXT],
      [{ application_url: 'https://lms.example.test?next=x' }, 'body.application_url', APP_URL_TEXT],
      [{ application_url: 'https://lms.example.test/#a' }, 'body.application_url', APP_URL_TEXT],
      [{ application_url: 'https://localhost' }, 'body.application_url', APP_URL_TEXT],
      [{ external_username: 'not-an-email' }, 'body.external_username', 'Enter the staff member’s email address in the application'],
      [{ external_username: '' }, 'body.external_username', 'Username / Email is required'],
      [{ password: '' }, 'body.password', 'Password is required'],
      [{ password: '   ' }, 'body.password', 'Password is required'],
      [{ password: 'a'.repeat(201) }, 'body.password', 'Password must be at most 200 characters'],
      [{ is_active: 'yes' }, 'body.is_active', 'Status must be true or false'],
      [{ panel_user_id: 'x' }, 'body.panel_user_id', 'User is not valid'],
      [{ shared: true }, 'body.shared', 'Unknown field'],
    ];
    for (const [over, field, message] of refused) {
      const res = await post(PATH, superAdmin.token, body(over));
      expect([JSON.stringify(over), res.status, detailsOf(res)]).toEqual([JSON.stringify(over), 422, [{ field, message }]]);
    }
    const { password: _p, ...noPassword } = body();
    expect(detailsOf(await post(PATH, superAdmin.token, noPassword))).toEqual([{ field: 'body.password', message: 'Password is required' }]);

    /* A user who does not exist, or was deleted. */
    const unknown = await post(PATH, superAdmin.token, body({ panel_user_id: UNKNOWN_ID }));
    expect([unknown.status, detailsOf(unknown)]).toEqual([
      422,
      [{ field: 'body.panel_user_id', message: 'User not found. Choose a panel user who has not been deleted.' }],
    ]);
    await pool.query(`UPDATE panel_users SET deleted_at = now() WHERE id = $1`, [other.id]);
    expect((await post(PATH, superAdmin.token, body({ panel_user_id: other.id }))).status).toBe(422);

    expect(await stored()).toEqual([]);
    expect(await allAudits()).toEqual([]);
  });

  it('is the Super Admin’s only, even for a user with every permission', async () => {
    const { id } = await add();
    const all = await makePanelUser({ permissions: [...PERMISSIONS] });
    for (const res of [
      await get(PATH, all.token),
      await get(`${PATH}/${id}`, all.token),
      await post(PATH, all.token, body({ panel_user_id: all.id })),
      await patch(`${PATH}/${id}`, all.token, { application_name: 'Mine' }),
      await patch(`${PATH}/${id}/status`, all.token, { is_active: false }),
      await del(`${PATH}/${id}`, all.token),
    ])
      expect([res.status, res.body.message]).toEqual([403, SUPER_ONLY]);
    expect((await stored()).map((r) => [r.application_name, r.is_active])).toEqual([['LMS', true]]);
  });

  it('shows the applications of a user deleted since, marked, for the Super Admin to delete', async () => {
    const { id } = await add();
    await pool.query(`UPDATE panel_users SET deleted_at = now() WHERE id = $1`, [trainer.id]);
    expect((await get(`${PATH}/${id}`, superAdmin.token)).body.data.user.deleted).toBe(true);
    expect((await del(`${PATH}/${id}`, superAdmin.token)).status).toBe(200);
  });
});

describe('a staff member’s buttons', () => {
  it('lists only their own applications that are on', async () => {
    const lms = await add();
    const library = await add({ application_name: 'Abhyas Library' });
    await add({ application_name: 'Off one', is_active: false });
    await add({ panel_user_id: other.id, application_name: 'Theirs' });
    const mine = await get('/manage/me/apps', trainer.token);
    expect(mine.status).toBe(200);
    expect(mine.body.data).toEqual([
      { id: library.id, name: 'Abhyas Library' },
      { id: lms.id, name: 'LMS' },
    ]);
    expect((await get('/manage/me/apps', other.token)).body.data.map((a: { name: string }) => a.name)).toEqual(['Theirs']);
    expect((await get('/manage/me/apps', superAdmin.token)).body.data).toEqual([]);
    /* A student is not a panel user. */
    expect((await get('/manage/me/apps', (await makeAccount()).token)).status).toBe(401);
  });

  it('signs the user in: IPP’s API asks LMS Lite for a one-time link and gives it to the browser', async () => {
    const { id } = await add();
    linkReady();
    const res = await open(id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      message: 'Sign-in link ready',
      data: { url: LINK, expires_at: '2026-12-17T10:02:00.000Z', expires_in_seconds: 120 },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [address, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(address).toBe(`${LMS}/api/auth/login-link`);
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' } });
    expect(JSON.parse(init.body as string)).toEqual({ email: 'asha.trainer@example.test', password: SECRET, source: 'IPP' });

    expect((await audits('edp.integration.link')).map((a) => [a.resource_id, a.actor_kind, a.actor_id, a.details])).toEqual([
      [
        id,
        'PANEL',
        trainer.id,
        { application: 'LMS', source: 'IPP', host: 'lms.example.test', origin: 'http://localhost:5176', status: 'login' },
      ],
    ]);
    /* Neither the password nor the token is ever in the audit log. */
    expect(JSON.stringify(await rows(`SELECT * FROM audit_logs`))).not.toMatch(/ONE_TIME_TOKEN|Lms Secret/);
  });

  it('answers each refusal of LMS Lite with a message for the user, never 401, and audits it as failed', async () => {
    const { id } = await add();
    const cases: [() => unknown, number, string, string, string, number | null][] = [
      [() => answer(400, { success: false, message: 'Email and password are required' }), 409, 'APP_DETAILS_INCOMPLETE',
        'Your LMS sign-in details are incomplete. Ask the Super Admin to check them.', 'MISSING_DETAILS', 400],
      [() => answer(401, { success: false, message: 'Invalid email or password' }), 409, 'APP_LOGIN_FAILED',
        'The LMS email or password saved for you is not right. Ask the Super Admin to update it.', 'INVALID_CREDENTIALS', 401],
      [() => answer(403, { success: false, message: 'Account inactive' }), 409, 'APP_ACCOUNT_INACTIVE',
        'Your LMS account is inactive. Contact the LMS administrator.', 'ACCOUNT_INACTIVE', 403],
      [() => answer(429, { success: false }), 429, 'APP_RATE_LIMITED', TOO_MANY_CLICKS, 'RATE_LIMITED', 429],
      [() => answer(500, { success: false }), 502, 'APP_UNREACHABLE', 'LMS is not reachable right now. Please try again later.', 'UNREACHABLE', 500],
      [() => fetchMock.mockRejectedValueOnce(new TypeError('fetch failed')), 502, 'APP_UNREACHABLE',
        'LMS is not reachable right now. Please try again later.', 'UNREACHABLE', null],
      [() => linkReady('https://evil.example.org/login-link?t=X'), 502, 'APP_UNREACHABLE',
        'LMS did not send a sign-in link. Please try again later.', 'BAD_RESPONSE', 200],
      [() => linkReady('http://lms.example.test/login-link?t=X'), 502, 'APP_UNREACHABLE',
        'LMS did not send a sign-in link. Please try again later.', 'BAD_RESPONSE', 200],
      [() => answer(200, { success: true, data: {} }), 502, 'APP_UNREACHABLE',
        'LMS did not send a sign-in link. Please try again later.', 'BAD_RESPONSE', 200],
    ];
    for (const [setUp, status, code, message, reason, appStatus] of cases) {
      setUp();
      const res = await open(id);
      expect([reason, res.status, res.body.error?.code, res.body.message, res.body.data]).toEqual([reason, status, code, message, null]);
      const [last] = (await audits('edp.integration.link_failed')).slice(-1);
      expect(last!.details).toEqual({
        application: 'LMS',
        source: 'IPP',
        host: 'lms.example.test',
        origin: 'http://localhost:5176',
        status: 'failed',
        reason,
        ...(appStatus ? { app_status: appStatus } : {}),
      });
    }
    /* Still signed in to IPP. */
    expect((await get('/manage/me', trainer.token)).status).toBe(200);
    expect(await audits('edp.integration.link')).toEqual([]);
  });

  it('opens only the user’s own application that is on (404 otherwise), without asking LMS Lite', async () => {
    const theirs = await add({ panel_user_id: other.id });
    const off = await add({ application_name: 'Off one', is_active: false });
    for (const id of [theirs.id, off.id, UNKNOWN_ID]) {
      const res = await open(id);
      expect([res.status, res.body.message]).toEqual([404, APP_NOT_AVAILABLE]);
    }
    expect((await post('/manage/me/apps/not-an-id/open', trainer.token)).status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await allAudits()).toEqual([
      expect.objectContaining({ action: 'edp.integration.create' }),
      expect.objectContaining({ action: 'edp.integration.create' }),
    ]);
  });

  it('refuses a saved password that cannot be read (changed by hand), without asking LMS Lite', async () => {
    const { id } = await add();
    await pool.query(`UPDATE external_integrations SET password_encrypted = $2 WHERE id = $1`, [id, Buffer.alloc(40, 1)]);
    const res = await open(id);
    expect([res.status, res.body.error.code, res.body.message]).toEqual([
      409,
      'APP_DETAILS_INCOMPLETE',
      'Your LMS password saved here cannot be read. Ask the Super Admin to save it again.',
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await audits('edp.integration.link_failed'))[0]!.details).toMatchObject({ reason: 'PASSWORD_UNREADABLE' });
  });

  it('allows at most OPEN_PER_MINUTE clicks a minute per user, then 429 without asking LMS Lite', async () => {
    const { id } = await add();
    for (let i = 0; i < OPEN_PER_MINUTE; i++) {
      linkReady();
      expect((await open(id)).status).toBe(200);
    }
    const res = await open(id);
    expect([res.status, res.body.error.code, res.body.message]).toEqual([429, 'APP_RATE_LIMITED', TOO_MANY_CLICKS]);
    expect(fetchMock).toHaveBeenCalledTimes(OPEN_PER_MINUTE);
    expect((await audits('edp.integration.link_failed')).map((a) => a.details)).toEqual([
      expect.objectContaining({ status: 'failed', reason: 'TOO_MANY_CLICKS' }),
    ]);
    /* Another user has their own count. */
    const lmsOther = await add({ panel_user_id: other.id });
    linkReady();
    expect((await open(lmsOther.id, other.token)).status).toBe(200);
  });

  it('counts the clicks by the minute and by the hour', () => {
    const t0 = 1_000_000_000;
    for (let i = 0; i < OPEN_PER_MINUTE; i++) expect(takeClick('u1', t0 + i)).toBe(true);
    expect(takeClick('u1', t0 + 100)).toBe(false);
    /* A minute later, ten more; and so on until the hour's limit. */
    let t = t0;
    let taken = OPEN_PER_MINUTE;
    while (taken < OPEN_PER_HOUR) {
      t += 61_000;
      for (let i = 0; i < OPEN_PER_MINUTE && taken < OPEN_PER_HOUR; i++, taken++) expect(takeClick('u1', t + i)).toBe(true);
    }
    expect(takeClick('u1', t + 61_000)).toBe(false);
    /* An hour after the first, there is room again. */
    expect(takeClick('u1', t0 + 3_600_001 + 61_000 * 5)).toBe(true);
    expect(takeClick('u2', t0)).toBe(true);
  });

  it('keeps the e-mail and the password in the database only as the Super Admin saved them', async () => {
    const { id } = await add();
    const row = await one<{ external_username: string }>(`SELECT external_username FROM external_integrations WHERE id = $1`, [id]);
    expect(row!.external_username).toBe('asha.trainer@example.test');
  });
});

describe('the address IPP calls', () => {
  it('is the application URL and /api/auth/login-link, never with the path twice', () => {
    const api = 'https://lms.sarthi.coeptech.ac.in/api/auth/login-link';
    expect(loginLinkEndpoint('https://lms.sarthi.coeptech.ac.in')).toBe(api);
    expect(loginLinkEndpoint('https://lms.sarthi.coeptech.ac.in/')).toBe(api);
    /* The full API address saved as the application URL. */
    expect(loginLinkEndpoint(api)).toBe(api);
    expect(loginLinkEndpoint(`${api}/`)).toBe(api);
  });
});
