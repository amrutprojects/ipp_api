import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../../src/db/pool';
import { PERMISSION_MODULES, PERMISSIONS } from '../../src/program/permissions';
import { superRoleId } from '../../src/program/panel-users';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { makePanelUser, makeRole, request, type TestPanelUser } from '../helpers/factory';
import { audits, detailsOf, fieldsOf, get, patch, post, UNKNOWN_ID } from './helpers';

/* Roles made in the panel (sets of the catalogue's permissions); the Super Admin's role is fixed. */
let admin: TestPanelUser;
let superRole: string;
beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('ADMIN', { name: 'Lead Auditor' });
  superRole = await superRoleId(pool);
});
afterAll(closeDatabase);

const del = (id: string, token = admin.token) => request('delete', `/manage/roles/${id}`, token);
const add = (body: object = {}, token = admin.token) =>
  post('/manage/roles', token, { name: 'Centre Auditor', permissions: ['students.view', 'documents.verify'], ...body });

describe('GET /manage/permissions', () => {
  it('is the catalogue by module, each action with its key', async () => {
    const res = await get('/manage/permissions', admin.token);
    expect(res.status).toBe(200);
    const modules = res.body.data as { key: string; centre_wise: boolean; actions: { key: string }[] }[];
    expect(modules.map((m) => m.key)).toEqual(PERMISSION_MODULES.map((m) => m.key));
    expect(modules.flatMap((m) => m.actions.map((a) => a.key))).toEqual([...PERMISSIONS]);
    expect(modules.find((m) => m.key === 'students')).toEqual({
      key: 'students',
      label: 'Students',
      centre_wise: true,
      actions: [
        { key: 'students.view', action: 'view', label: 'View' },
        { key: 'students.create', action: 'create', label: 'Fill a new form (at the centre)' },
        { key: 'students.export', action: 'export', label: 'Export' },
        { key: 'students.edit', action: 'edit', label: 'Edit form and documents' },
        { key: 'students.delete', action: 'delete', label: 'Delete and restore' },
      ],
    });
    expect(modules.find((m) => m.key === 'masters')!.centre_wise).toBe(false);
  });
});

describe('roles', () => {
  it("lists the Super Admin's first, with every permission and its users", async () => {
    const viewer = await makePanelUser('VIEWER');
    const roles = (await get('/manage/roles', admin.token)).body.data as {
      id: string;
      name: string;
      is_super: boolean;
      permissions: string[];
      users: number;
      active_users: number;
    }[];
    expect(roles[0]).toMatchObject({ id: superRole, name: 'Super Admin', is_super: true, is_active: true, users: 1, active_users: 1 });
    expect(roles[0]!.permissions).toEqual([...PERMISSIONS]);
    expect(roles.find((r) => r.id === viewer.roleId)).toMatchObject({ name: 'Viewer', is_super: false, users: 1 });
  });

  it('adds a role, changes it, and its users get the change at once', async () => {
    const res = await add({ name: '  Centre Auditor ', description: 'Checks documents' });
    expect(res.status).toBe(201);
    expect(res.body.message).toBe('Role added');
    expect(res.body.data).toEqual({
      id: expect.any(String),
      name: 'Centre Auditor',
      description: 'Checks documents',
      is_super: false,
      is_active: true,
      permissions: ['documents.verify', 'students.view'],
      users: 0,
      active_users: 0,
      created_at: expect.any(String),
      updated_at: expect.any(String),
    });
    const id = res.body.data.id as string;
    expect((await get(`/manage/roles/${id}`, admin.token)).body.data).toEqual(res.body.data);
    const user = await makePanelUser({ permissions: [] });
    await pool.query(`UPDATE panel_users SET role_id = $2 WHERE id = $1`, [user.id, id]);
    expect((await get('/manage/me', user.token)).body.data.permissions).toEqual(['documents.verify', 'students.view']);

    const changed = await patch(`/manage/roles/${id}`, admin.token, { permissions: ['batches.view', 'batches.view'] });
    expect(changed.status).toBe(200);
    expect(changed.body.message).toBe('Role saved');
    expect(changed.body.data).toMatchObject({ name: 'Centre Auditor', permissions: ['batches.view'], users: 1 });
    expect((await get('/manage/me', user.token)).body.data.permissions).toEqual(['batches.view']);
    expect((await get('/manage/applicants', user.token)).status).toBe(200);
    expect((await get('/manage/dashboard', user.token)).status).toBe(403);
    /* Switched off: its users may do nothing (and cannot be given it). */
    expect((await patch(`/manage/roles/${id}`, admin.token, { is_active: false })).body.data.is_active).toBe(false);
    expect((await get('/manage/me', user.token)).body.data.permissions).toEqual([]);
    expect((await get('/manage/applicants', user.token)).status).toBe(403);

    expect((await audits('edp.role.create')).map((a) => [a.resource_id, a.actor_id])).toEqual([[id, admin.id]]);
    expect(await audits('edp.role.update')).toHaveLength(2);
  });

  it('validates a role, and takes a name once', async () => {
    expect(fieldsOf(await post('/manage/roles', admin.token, {}))).toEqual(['body.name', 'body.permissions']);
    expect(detailsOf(await add({ permissions: ['students.fly'] }))).toEqual([
      { field: 'body.permissions.0', message: 'Unknown permission' },
    ]);
    expect(fieldsOf(await add({ name: 'X', is_super: true }))).toEqual(['body.is_super', 'body.name']);
    expect((await add()).status).toBe(201);
    const twice = await add({ name: 'centre auditor' });
    expect([twice.status, twice.body.message]).toEqual([409, 'A role with this name already exists']);
    expect(fieldsOf(await patch(`/manage/roles/${UNKNOWN_ID}`, admin.token, {}))).toEqual(['body']);
    expect((await patch(`/manage/roles/${UNKNOWN_ID}`, admin.token, { name: 'Nobody' })).status).toBe(404);
    expect((await get(`/manage/roles/not-an-id`, admin.token)).status).toBe(404);
  });

  it("never changes or deletes the Super Admin's role", async () => {
    for (const res of [
      await patch(`/manage/roles/${superRole}`, admin.token, { name: 'Boss' }),
      await patch(`/manage/roles/${superRole}`, admin.token, { is_active: false }),
      await patch(`/manage/roles/${superRole}`, admin.token, { permissions: ['students.view'] }),
      await del(superRole),
    ])
      expect([res.status, res.body.message]).toEqual([409, "The Super Admin's role cannot be changed or deleted."]);
    expect((await get(`/manage/roles/${superRole}`, admin.token)).body.data).toMatchObject({
      name: 'Super Admin',
      is_active: true,
      permissions: [...PERMISSIONS],
    });
  });

  it('deletes a role nobody has; one with users is refused with ROLE_IN_USE', async () => {
    const used = await makeRole(['students.view'], 'Used role');
    const user = await makePanelUser({ permissions: [] });
    await pool.query(`UPDATE panel_users SET role_id = $2 WHERE id = $1`, [user.id, used]);
    const refused = await del(used);
    expect([refused.status, refused.body.error.code, refused.body.message]).toEqual([
      409,
      'ROLE_IN_USE',
      'This role has 1 user. Give them another role before deleting it.',
    ]);
    /* Also when the user is switched off. */
    await pool.query(`UPDATE panel_users SET is_active = false WHERE id = $1`, [user.id]);
    expect((await del(used)).body.error.code).toBe('ROLE_IN_USE');
    /* A deleted user no longer counts. */
    await pool.query(`UPDATE panel_users SET deleted_at = now() WHERE id = $1`, [user.id]);
    const res = await del(used);
    expect([res.status, res.body.message]).toEqual([200, 'Role deleted']);
    expect((await get('/manage/roles', admin.token)).body.data.map((r: { id: string }) => r.id)).not.toContain(used);
    expect((await get(`/manage/roles/${used}`, admin.token)).status).toBe(404);
    expect((await del(used)).status).toBe(404);
    /* Its name is free again. */
    expect((await add({ name: 'Used role' })).status).toBe(201);
    expect((await audits('edp.role.delete')).map((a) => a.resource_id)).toEqual([used]);
  });

  it('is for the Super Admin only', async () => {
    const all = await makePanelUser({ permissions: [...PERMISSIONS] });
    const role = await makeRole(['students.view']);
    for (const res of [
      await get('/manage/permissions', all.token),
      await get('/manage/roles', all.token),
      await get(`/manage/roles/${role}`, all.token),
      await add({}, all.token),
      await patch(`/manage/roles/${role}`, all.token, { name: 'Mine now' }),
      await del(role, all.token),
    ])
      expect([res.status, res.body.error.code]).toEqual([403, 'FORBIDDEN']);
  });
});
