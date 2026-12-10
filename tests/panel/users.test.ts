import bcrypt from 'bcrypt';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { one, pool } from '../../src/db/pool';
import { SUPER_ONLY } from '../../src/http/auth';
import { PERMISSIONS } from '../../src/program/permissions';
import { superRoleId, viewerRoleId } from '../../src/program/panel-users';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { makeCentre, makePanelUser, makeRole, PASSWORD, request, type TestPanelUser } from '../helpers/factory';
import { audits, detailsOf, fieldsOf, get, patch, post, put, UNKNOWN_ID } from './helpers';

let admin: TestPanelUser;
let superRole: string;
let viewerRole: string;
beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('ADMIN', { name: 'Lead Auditor', email: 'lead.auditor@example.test' });
  superRole = await superRoleId(pool);
  viewerRole = await viewerRoleId(pool);
});
afterAll(closeDatabase);

const login = (email: string, password = PASSWORD) => post('/manage/auth/login', undefined, { email, password });
const SUPER = { id: expect.any(String), name: 'Super Admin', is_super: true };
const VIEWER_PERMISSIONS = [
  'centres.view',
  'cms.view',
  'dashboard.view',
  'documents.view',
  'batches.export',
  'batches.view',
  'final_approved.view',
  'followups.view',
  'link.view',
  'masters.view',
  'settings.view',
  'students.export',
  'students.view',
  'technologies.view',
].sort();

describe('POST /manage/auth/login', () => {
  it('signs a panel user in with the email or the username, and remembers when', async () => {
    const res = await login('  LEAD.Auditor@example.test ');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, status: 200, message: 'Logged in' });
    const profile = {
      id: admin.id,
      name: 'Lead Auditor',
      email: 'lead.auditor@example.test',
      username: admin.username,
      role: SUPER,
      is_super: true,
      permissions: [...PERMISSIONS].sort(),
      centres: null,
      all_centres: true,
    };
    expect(res.body.data).toEqual({ token: expect.any(String), expires_at: expect.any(String), admin: profile });
    const hours = (Date.parse(res.body.data.expires_at) - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(11.9);
    expect(hours).toBeLessThanOrEqual(12);
    expect((await get('/manage/me', res.body.data.token)).body.data).toEqual(profile);
    const [listed] = (await get('/manage/users', admin.token)).body.data;
    expect(Date.now() - Date.parse(listed.last_login_at)).toBeLessThan(60_000);
    /* By the username, under `login` or under `email` as the panel sent it before. */
    const byName = await post('/manage/auth/login', undefined, { login: admin.username.toUpperCase(), password: PASSWORD });
    expect(byName.status).toBe(200);
    expect(byName.body.data.admin.id).toBe(admin.id);
    expect((await login(admin.username)).status).toBe(200);
  });

  it("answers with the user's role, permissions and centres", async () => {
    const centre = await makeCentre({ name: 'Pune Centre', code: 'PC1' });
    const user = await makePanelUser({ permissions: ['students.view', 'students.edit'] }, { centres: [centre] });
    await pool.query(`INSERT INTO user_permissions (user_id, permission, allowed) VALUES ($1, 'batches.view', true), ($1, 'students.edit', false)`, [
      user.id,
    ]);
    const res = await post('/manage/auth/login', undefined, { login: user.username, password: PASSWORD });
    expect(res.body.data.admin).toEqual({
      id: user.id,
      name: user.name,
      email: user.email,
      username: user.username,
      role: { id: user.roleId, name: expect.any(String), is_super: false },
      is_super: false,
      /* The role's, with the user's own grant added and denial taken away. */
      permissions: ['batches.view', 'students.view'],
      centres: [{ id: centre, name: 'Pune Centre', code: 'PC1' }],
      all_centres: false,
    });
    const viewer = await makePanelUser('VIEWER');
    expect((await get('/manage/me', viewer.token)).body.data).toMatchObject({
      role: { id: viewerRole, name: 'Viewer', is_super: false },
      permissions: VIEWER_PERMISSIONS,
      centres: null,
      all_centres: true,
    });
  });

  it('gives one answer for an unknown login, a wrong password, an inactive or deleted account and an inactive role', async () => {
    const inactive = await makePanelUser('VIEWER');
    await pool.query(`UPDATE panel_users SET is_active = false WHERE id = $1`, [inactive.id]);
    const deleted = await makePanelUser('VIEWER');
    await pool.query(`UPDATE panel_users SET deleted_at = now() WHERE id = $1`, [deleted.id]);
    for (const res of [
      await login('nobody@example.test'),
      await login('nobody'),
      await login(admin.email, 'Wrong-pass-1'),
      await login(admin.username, 'Wrong-pass-1'),
      await login(inactive.email),
      await login(deleted.email),
    ]) {
      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({
        message: 'Incorrect email/username or password',
        data: null,
        error: { code: 'UNAUTHORIZED' },
      });
    }
  });

  it('validates the login and the password', async () => {
    expect(detailsOf(await post('/manage/auth/login', undefined, {}))).toEqual([
      { field: 'body.password', message: 'Password is required' },
    ]);
    expect(detailsOf(await post('/manage/auth/login', undefined, { password: PASSWORD }))).toEqual([
      { field: 'body.login', message: 'Email or username is required' },
    ]);
    expect(detailsOf(await login('someone', ''))).toEqual([{ field: 'body.password', message: 'Password is required' }]);
    expect(fieldsOf(await login(admin.email, 'x'.repeat(201)))).toEqual(['body.password']);
    expect(
      detailsOf(await post('/manage/auth/login', undefined, { email: admin.email, password: PASSWORD, remember: true })),
    ).toEqual([{ field: 'body.remember', message: 'Unknown field' }]);
  });

  it('lets an account wait after 10 wrong passwords in 15 minutes; a right one clears the count', async () => {
    for (let i = 0; i < 9; i++) expect((await login(admin.email, 'Wrong-pass-1')).status).toBe(401);
    expect((await login(admin.email)).status).toBe(200);
    for (let i = 0; i < 10; i++) expect((await login(admin.email, 'Wrong-pass-1')).status).toBe(401);
    /* Also the right password now, by the username too. */
    const refused = await login(admin.email);
    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({
      message: 'Too many attempts. Please try again later.',
      error: { code: 'RATE_LIMITED' },
    });
    expect((await login(admin.username)).status).toBe(429);
    /* Another account is not affected. */
    const other = await makePanelUser('VIEWER');
    expect((await login(other.email)).status).toBe(200);
    /* The window is over: the count starts again. */
    await pool.query(`UPDATE panel_users SET failed_window_start = now() - interval '15 minutes 1 second' WHERE id = $1`, [
      admin.id,
    ]);
    expect((await login(admin.email, 'Wrong-pass-1')).status).toBe(401);
    expect(await one(`SELECT failed_logins FROM panel_users WHERE id = $1`, [admin.id])).toEqual({ failed_logins: 1 });
    expect((await login(admin.email)).status).toBe(200);
    expect(await one(`SELECT failed_logins, failed_window_start FROM panel_users WHERE id = $1`, [admin.id])).toEqual({
      failed_logins: 0,
      failed_window_start: null,
    });
  });

  it('counts tries made at the same time', async () => {
    const all = await Promise.all(Array.from({ length: 16 }, () => login(admin.email, 'Wrong-pass-1')));
    expect(all.filter((r) => r.status === 401)).toHaveLength(10);
    expect(all.filter((r) => r.status === 429)).toHaveLength(6);
  });
});

describe('panel users', () => {
  let centre: string;
  beforeEach(async () => {
    centre = await makeCentre({ name: 'Nashik Centre', code: 'NC1' });
  });
  const add = (over: object = {}, token = admin.token) =>
    post('/manage/users', token, {
      name: 'Priya Viewer',
      username: 'Priya.V',
      email: 'Priya.Viewer@example.test',
      mobile: '9876543210',
      password: 'Viewer-pass-1',
      role_id: viewerRole,
      centre_ids: [centre],
      ...over,
    });

  it('adds a user with a role and centres, who can then sign in; the list is newest first', async () => {
    const res = await add({ name: '  Priya Viewer ', permissions: [{ permission: 'students.edit', allowed: true }] });
    expect(res.status).toBe(201);
    expect(res.body.message).toBe('User added');
    expect(res.body.data).toEqual({
      id: expect.any(String),
      name: 'Priya Viewer',
      username: 'priya.v',
      email: 'priya.viewer@example.test',
      mobile: '9876543210',
      role: { id: viewerRole, name: 'Viewer', is_super: false },
      all_centres: false,
      centres: [{ id: centre, name: 'Nashik Centre', code: 'NC1' }],
      districts: [],
      permissions: [{ permission: 'students.edit', allowed: true }],
      is_active: true,
      last_login_at: null,
      created_at: expect.any(String),
      updated_at: expect.any(String),
    });
    const signedIn = await post('/manage/auth/login', undefined, { login: 'priya.v', password: 'Viewer-pass-1' });
    expect(signedIn.body.data.admin).toMatchObject({
      role: { id: viewerRole, is_super: false },
      centres: [{ id: centre }],
      all_centres: false,
    });
    expect(signedIn.body.data.admin.permissions).toContain('students.edit');
    const list = await get('/manage/users', admin.token);
    expect(list.body.meta).toBeUndefined();
    expect(list.body.data.map((u: { email: string }) => u.email)).toEqual([
      'priya.viewer@example.test',
      'lead.auditor@example.test',
    ]);
    expect(list.body.data[1]).toMatchObject({ role: SUPER, all_centres: true });
    expect(Object.keys(list.body.data[0]).sort()).toEqual(Object.keys(res.body.data).sort());
    /* Signed in since: when, and so changed. */
    expect((await get(`/manage/users/${res.body.data.id}`, admin.token)).body.data).toEqual({
      ...res.body.data,
      last_login_at: expect.any(String),
      updated_at: expect.any(String),
    });

    const stored = (await one<{ password_hash: string }>(`SELECT password_hash FROM panel_users WHERE id = $1`, [
      res.body.data.id,
    ]))!;
    expect(await bcrypt.compare('Viewer-pass-1', stored.password_hash)).toBe(true);
    const [event] = await audits('edp.user.create');
    expect(event).toMatchObject({
      resource: 'panel_user',
      resource_id: res.body.data.id,
      actor_kind: 'PANEL',
      actor_id: admin.id,
      details: { roleId: viewerRole, allCentres: false, centres: 1 },
    });
    expect(JSON.stringify(event)).not.toMatch(/priya|Viewer-pass/i);
  });

  it('filters the list by search, role, centre and status', async () => {
    const priya = (await add()).body.data.id as string;
    const ids = async (query: string) =>
      ((await get(`/manage/users${query}`, admin.token)).body.data as { id: string }[]).map((u) => u.id);
    expect(await ids('?search=priya')).toEqual([priya]);
    expect(await ids(`?role_id=${superRole}`)).toEqual([admin.id]);
    /* The Super Admin is of every centre. */
    expect((await ids(`?centre_id=${centre}`)).sort()).toEqual([admin.id, priya].sort());
    expect(await ids(`?centre_id=${await makeCentre()}`)).toEqual([admin.id]);
    await patch(`/manage/users/${priya}/status`, admin.token, { is_active: false });
    expect(await ids('?status=INACTIVE')).toEqual([priya]);
  });

  it('validates a new user', async () => {
    const bad = await add({ name: 'V', username: 'a b', email: 'nope', password: 'short', role_id: 'BOSS' });
    expect(bad.status).toBe(422);
    expect(bad.body.message).toBe('Validation failed');
    expect(fieldsOf(bad)).toEqual(['body.email', 'body.name', 'body.password', 'body.password', 'body.role_id', 'body.username']);
    expect(fieldsOf(await post('/manage/users', admin.token, {}))).toEqual([
      'body.email',
      'body.name',
      'body.password',
      'body.role_id',
      'body.username',
    ]);
    /* Longer than bcrypt reads, in characters or in bytes. */
    for (const password of ['x'.repeat(72) + '1', 'अ'.repeat(24) + 'a1'])
      expect((await add({ password })).body.error.details[0]).toEqual({
        field: 'body.password',
        message: 'Password must be at most 72 characters',
      });
    expect(detailsOf(await add({ is_active: true }))).toEqual([{ field: 'body.is_active', message: 'Unknown field' }]);
    expect(detailsOf(await add({ name: 'A\u0000b' }))).toEqual([
      { field: 'body.name', message: 'Name contains characters that cannot be saved' },
    ]);
    /* The role must exist and be on; the centres must exist, at least one unless all. */
    expect(detailsOf(await add({ role_id: UNKNOWN_ID }))).toEqual([{ field: 'body.role_id', message: 'Role not found' }]);
    const off = await makeRole(['students.view']);
    await pool.query(`UPDATE roles SET is_active = false WHERE id = $1`, [off]);
    expect(detailsOf(await add({ role_id: off }))).toEqual([
      { field: 'body.role_id', message: 'This role is inactive. Choose an active role.' },
    ]);
    expect(detailsOf(await add({ centre_ids: [] }))).toEqual([
      { field: 'body.centre_ids', message: 'Select at least one centre, or all centres' },
    ]);
    expect(detailsOf(await add({ centre_ids: [UNKNOWN_ID] }))).toEqual([{ field: 'body.centre_ids', message: 'Centre not found' }]);
    expect(fieldsOf(await add({ permissions: [{ permission: 'students.fly', allowed: true }] }))).toEqual([
      'body.permissions.0.permission',
    ]);
    expect((await add({ centre_ids: [], all_centres: true })).status).toBe(201);
  });

  it('refuses an email or username in use, also of an inactive user, and by two at once; a deleted one is free again', async () => {
    const first = await add();
    await pool.query(`UPDATE panel_users SET is_active = false WHERE id = $1`, [first.body.data.id]);
    const twice = await add({ name: 'Someone Else', username: 'someone' });
    expect(twice.status).toBe(409);
    expect(twice.body).toMatchObject({ message: 'A user with this email already exists', error: { code: 'CONFLICT' } });
    const sameName = await add({ email: 'other@example.test' });
    expect(sameName.status).toBe(409);
    expect(sameName.body.message).toBe('A user with this username already exists');
    await pool.query(`UPDATE panel_users SET deleted_at = now() WHERE id = $1`, [first.body.data.id]);
    const race = await Promise.all([add(), add()]);
    expect(race.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it('switches a user off and on', async () => {
    const viewer = await makePanelUser('VIEWER');
    const off = await patch(`/manage/users/${viewer.id}/status`, admin.token, { is_active: false });
    expect(off.status).toBe(200);
    expect(off.body.message).toBe('User deactivated');
    expect(off.body.data).toMatchObject({ id: viewer.id, name: viewer.name, email: viewer.email, is_active: false });
    expect((await get('/manage/me', viewer.token)).status).toBe(401);
    expect((await login(viewer.email)).status).toBe(401);
    const on = await patch(`/manage/users/${viewer.id}/status`, admin.token, { is_active: true });
    expect(on.body).toMatchObject({ message: 'User activated', data: { is_active: true } });
    /* The same once more changes nothing, and is not recorded. */
    expect((await patch(`/manage/users/${viewer.id}/status`, admin.token, { is_active: true })).status).toBe(200);
    expect((await audits('edp.user.status')).map((a) => [a.resource_id, a.actor_id, a.details])).toEqual([
      [viewer.id, admin.id, { isActive: false }],
      [viewer.id, admin.id, { isActive: true }],
    ]);
  });

  it('answers 404 for an unknown user, and 422 for a wrong body', async () => {
    for (const id of [UNKNOWN_ID, 'abc']) {
      const res = await patch(`/manage/users/${id}/status`, admin.token, { is_active: false });
      expect(res.status).toBe(404);
      expect(res.body.message).toBe('User not found');
      expect((await get(`/manage/users/${id}`, admin.token)).status).toBe(404);
    }
    expect(detailsOf(await patch(`/manage/users/${admin.id}/status`, admin.token, {}))).toEqual([
      { field: 'body.is_active', message: 'is_active is required' },
    ]);
    expect(detailsOf(await patch(`/manage/users/${admin.id}/status`, admin.token, { is_active: 'no' }))).toEqual([
      { field: 'body.is_active', message: 'is_active must be true or false' },
    ]);
  });

  it('lets nobody deactivate their own account', async () => {
    await makePanelUser('ADMIN');
    const res = await patch(`/manage/users/${admin.id}/status`, admin.token, { is_active: false });
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('You cannot deactivate your own account');
  });

  it('is for the Super Admin only', async () => {
    const all = await makePanelUser({ permissions: [...PERMISSIONS] });
    for (const res of [
      await get('/manage/users', all.token),
      await get(`/manage/users/${admin.id}`, all.token),
      await add({}, all.token),
      await patch(`/manage/users/${admin.id}`, all.token, { name: 'Not me' }),
      await patch(`/manage/users/${admin.id}/status`, all.token, { is_active: false }),
      await put(`/manage/users/${admin.id}/password`, all.token, { password: 'Other-pass-1' }),
      await request('delete', `/manage/users/${admin.id}`, all.token),
    ])
      expect([res.status, res.body.message]).toEqual([403, SUPER_ONLY]);
  });

  it('keeps one active Super Admin, also when two deactivate each other at the same moment', async () => {
    const other = await makePanelUser('ADMIN');
    const off = (id: string, token: string) => patch(`/manage/users/${id}/status`, token, { is_active: false });
    const active = async () =>
      (await one<{ n: number }>(
        `SELECT count(*)::int AS n FROM panel_users u JOIN roles r ON r.id = u.role_id
         WHERE r.is_super AND u.is_active AND u.deleted_at IS NULL`,
      ))!.n;
    for (let round = 0; round < 5; round++) {
      await pool.query(`UPDATE panel_users SET is_active = true`);
      const both = await Promise.all([off(other.id, admin.token), off(admin.id, other.token)]);
      const statuses = both.map((r) => r.status).sort();
      /* The second is too late: it finds itself the last one's, or no longer signed in. */
      expect(statuses[0]).toBe(200);
      expect([401, 409]).toContain(statuses[1]);
      expect(await active()).toBe(1);
    }
    /* With a third one, a Super Admin deactivated meanwhile changes nothing any more. */
    await pool.query(`UPDATE panel_users SET is_active = true`);
    await makePanelUser('ADMIN');
    const both = await Promise.all([off(other.id, admin.token), off(admin.id, other.token)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 401]);
    expect(await active()).toBe(2);
  });

  it('keeps one active Super Admin when two give each other another role at the same moment (LAST_SUPER)', async () => {
    const other = await makePanelUser('ADMIN');
    const demote = (id: string, token: string) => patch(`/manage/users/${id}`, token, { role_id: viewerRole });
    const supers = async () =>
      (await one<{ n: number }>(
        `SELECT count(*)::int AS n FROM panel_users u JOIN roles r ON r.id = u.role_id
         WHERE r.is_super AND u.is_active AND u.deleted_at IS NULL`,
      ))!.n;
    for (let round = 0; round < 5; round++) {
      await pool.query(`UPDATE panel_users SET role_id = $1 WHERE id = ANY($2::uuid[])`, [superRole, [admin.id, other.id]]);
      const both = await Promise.all([demote(other.id, admin.token), demote(admin.id, other.token)]);
      const [won, lost] = [...both].sort((a, b) => a.status - b.status);
      expect(won!.status).toBe(200);
      /* Too late: no longer a Super Admin (403), or no longer signed in as one (401), or the last one's (409). */
      expect([401, 403, 409]).toContain(lost!.status);
      if (lost!.status === 409) expect(lost!.body.message).toBe('At least one active Super Admin must remain.');
      expect(await supers()).toBe(1);
    }
  });
});

describe('editing and deleting panel users', () => {
  const del = (id: string, token = admin.token) => request('delete', `/manage/users/${id}`, token);
  const edit = (id: string, body: object, token = admin.token) => patch(`/manage/users/${id}`, token, body);

  it('changes the details, role, centres and own permissions; they count at once', async () => {
    const viewer = await makePanelUser('VIEWER', { name: 'Priya', email: 'priya@example.test' });
    const res = await edit(viewer.id, {
      name: ' Priya Kale ',
      email: 'Priya.Kale@Example.test',
      username: 'Priya.Kale',
      mobile: '9876543210',
    });
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('User saved');
    expect(res.body.data).toMatchObject({
      id: viewer.id,
      name: 'Priya Kale',
      email: 'priya.kale@example.test',
      username: 'priya.kale',
      mobile: '9876543210',
      role: { id: viewerRole, name: 'Viewer', is_super: false },
    });
    expect((await post('/manage/auth/login', undefined, { login: 'priya.kale', password: PASSWORD })).status).toBe(200);

    const centre = await makeCentre();
    const role = await makeRole(['students.view', 'students.edit']);
    const changed = await edit(viewer.id, {
      role_id: role,
      centre_ids: [centre],
      all_centres: false,
      permissions: [{ permission: 'students.edit', allowed: false }],
    });
    expect(changed.status).toBe(200);
    expect(changed.body.data).toMatchObject({
      role: { id: role, is_super: false },
      all_centres: false,
      centres: [{ id: centre }],
      permissions: [{ permission: 'students.edit', allowed: false }],
    });
    expect((await get('/manage/me', viewer.token)).body.data).toMatchObject({
      permissions: ['students.view'],
      centres: [{ id: centre }],
      all_centres: false,
    });
    /* Made a Super Admin: every permission and centre. */
    expect((await edit(viewer.id, { role_id: superRole })).body.data).toMatchObject({ role: SUPER, all_centres: true });
    expect((await get('/manage/me', viewer.token)).body.data).toMatchObject({ is_super: true, centres: null });
    const [event] = await audits('edp.user.update');
    expect(event).toMatchObject({ resource_id: viewer.id, actor_id: admin.id, details: { roleId: viewerRole } });
    expect(JSON.stringify(event)).not.toMatch(/priya/i);
  });

  it("refuses a taken email or username, one's own role, centres or permissions, a wrong body and an unknown user", async () => {
    const viewer = await makePanelUser('VIEWER');
    expect((await edit(viewer.id, { email: 'lead.auditor@example.test' })).status).toBe(409);
    expect((await edit(viewer.id, { username: admin.username })).body.message).toBe('A user with this username already exists');
    const own = await edit(admin.id, { role_id: viewerRole });
    expect({ status: own.status, message: own.body.message }).toEqual({ status: 409, message: 'You cannot change your own role' });
    for (const body of [
      { centre_ids: [await makeCentre()] },
      { all_centres: false },
      { permissions: [{ permission: 'students.view', allowed: false }] },
    ]) {
      const res = await edit(admin.id, body);
      expect({ status: res.status, message: res.body.message }).toEqual({
        status: 409,
        message: 'You cannot change your own centres or permissions',
      });
    }
    expect((await edit(admin.id, { name: 'Lead Auditor (HQ)', role_id: superRole })).status).toBe(200);
    expect(fieldsOf(await edit(viewer.id, {}))).toEqual(['body']);
    expect(fieldsOf(await edit(viewer.id, { role_id: 'BOSS', email: 'x' }))).toEqual(['body.email', 'body.role_id']);
    expect((await edit(UNKNOWN_ID, { name: 'Nobody' })).status).toBe(404);
    expect((await edit(viewer.id, { name: 'Not me' }, viewer.token)).status).toBe(403);
  });

  it('sets a password: the user is signed out and signs in with the new one', async () => {
    const viewer = await makePanelUser('VIEWER');
    const res = await put(`/manage/users/${viewer.id}/password`, admin.token, { password: 'Brand-new-1' });
    expect({ status: res.status, message: res.body.message }).toEqual({ status: 200, message: 'Password changed' });
    expect((await get('/manage/me', viewer.token)).status).toBe(401);
    expect((await login(viewer.email)).status).toBe(401);
    expect((await login(viewer.email, 'Brand-new-1')).status).toBe(200);
    expect(fieldsOf(await put(`/manage/users/${viewer.id}/password`, admin.token, { password: 'short' }))).toContain(
      'body.password',
    );
    expect((await audits('edp.user.password')).map((a) => a.resource_id)).toEqual([viewer.id]);
  });

  it('deletes a user: signed out at once, cannot sign in, the email is free again', async () => {
    const viewer = await makePanelUser('VIEWER', { email: 'gone@example.test' });
    const res = await del(viewer.id);
    expect({ status: res.status, message: res.body.message }).toEqual({ status: 200, message: 'User deleted' });
    expect((await get('/manage/me', viewer.token)).status).toBe(401);
    expect((await login('gone@example.test')).status).toBe(401);
    expect((await get('/manage/users', admin.token)).body.data.map((u: { id: string }) => u.id)).not.toContain(viewer.id);
    expect((await del(viewer.id)).status).toBe(404);
    expect((await makePanelUser('VIEWER', { email: 'gone@example.test' })).id).not.toBe(viewer.id);
    const [event] = await audits('edp.user.delete');
    expect(event).toMatchObject({ resource_id: viewer.id, actor_id: admin.id, details: { roleId: viewerRole } });
  });

  it('lets nobody delete themself, and keeps one active Super Admin', async () => {
    const own = await del(admin.id);
    expect({ status: own.status, message: own.body.message }).toEqual({ status: 409, message: 'You cannot delete your own account' });
    const other = await makePanelUser('ADMIN');
    await pool.query(`UPDATE panel_users SET is_active = false WHERE id = $1`, [admin.id]);
    /* The other one is now the only active Super Admin: the inactive one may not take it away. */
    expect((await del(other.id)).status).toBe(401);
    await pool.query(`UPDATE panel_users SET is_active = true WHERE id = $1`, [admin.id]);
    expect((await edit(other.id, { role_id: viewerRole })).status).toBe(200);
    expect((await del(other.id)).status).toBe(200);
    expect((await del(admin.id, (await makePanelUser('VIEWER')).token)).status).toBe(403);
  });
});
