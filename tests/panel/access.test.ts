import supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { env } from '../../src/config/env';
import { pool } from '../../src/db/pool';
import { NOT_ALLOWED, SUPER_ONLY } from '../../src/http/auth';
import { panelApis } from '../../src/modules/panel';
import { PERMISSIONS, type Permission } from '../../src/program/permissions';
import { viewerRoleId } from '../../src/program/panel-users';
import { closeDatabase, resetDatabase } from '../helpers/db';
import {
  app,
  BASE,
  makeAccount,
  makeApplication,
  makeBatch,
  makeCentre,
  makePanelUser,
  makeRole,
  type TestPanelUser,
} from '../helpers/factory';
import { get, post, put, UNKNOWN_ID } from './helpers';

type Scope = { student: string } | { batch: string } | { centre: string };
type Row = [method: string, path: string, auth: 'public' | 'panel' | 'super', can: Permission | Permission[] | null, scope?: Scope];
/* Who may call what: every endpoint of the panel, as declared (permission: any of them; scope: the record must be of the user's centres). */
const ENDPOINTS: Row[] = [
  ['post', '/manage/auth/login', 'public', null],
  ['get', '/manage/me', 'panel', null],
  ['get', '/manage/users', 'super', null],
  ['get', '/manage/users/:id', 'super', null],
  ['post', '/manage/users', 'super', null],
  ['patch', '/manage/users/:id', 'super', null],
  ['put', '/manage/users/:id/password', 'super', null],
  ['delete', '/manage/users/:id', 'super', null],
  ['patch', '/manage/users/:id/status', 'super', null],
  ['get', '/manage/permissions', 'super', null],
  ['get', '/manage/roles', 'super', null],
  ['get', '/manage/roles/:id', 'super', null],
  ['post', '/manage/roles', 'super', null],
  ['patch', '/manage/roles/:id', 'super', null],
  ['delete', '/manage/roles/:id', 'super', null],
  ['get', '/manage/activity', 'panel', 'activity.view'],
  ['get', '/manage/overview', 'super', null],
  ['get', '/manage/summary', 'panel', ['students.view', 'dashboard.view']],
  ['get', '/manage/filters', 'panel', ['students.view', 'dashboard.view', 'batches.view', 'settings.view']],
  ['get', '/manage/applicants', 'panel', ['students.view', 'batches.view']],
  ['get', '/manage/applicants/trash', 'panel', 'students.delete'],
  ['get', '/manage/applicants/trash/export.xlsx', 'panel', 'students.delete'],
  ['get', '/manage/applicants/trash/export.pdf', 'panel', 'students.delete'],
  ['get', '/manage/applicants/export.xlsx', 'panel', 'students.export'],
  ['get', '/manage/applicants/export.pdf', 'panel', 'students.export'],
  ['delete', '/manage/applicants/:id', 'panel', 'students.delete', { student: 'id' }],
  ['post', '/manage/applicants/:id/restore', 'panel', 'students.delete', { student: 'id' }],
  ['get', '/manage/applicants/:id', 'panel', ['students.view', 'batches.view'], { student: 'id' }],
  ['get', '/manage/dashboard', 'panel', 'dashboard.view'],
  ['post', '/manage/applicants/approve-selected', 'panel', 'approval.approve'],
  ['post', '/manage/applicants/:id/approve', 'panel', 'approval.approve', { student: 'id' }],
  ['post', '/manage/applicants/:id/documents/:docType/verify', 'panel', 'documents.verify', { student: 'id' }],
  ['get', '/manage/applicants/:id/returns', 'panel', 'students.view', { student: 'id' }],
  ['post', '/manage/applicants/:id/history/clear', 'panel', 'batch_changes.manage', { student: 'id' }],
  ['get', '/manage/applicants/:id/batch-options', 'panel', 'batch_changes.manage', { student: 'id' }],
  ['post', '/manage/applicants/:id/batch', 'panel', 'batch_changes.manage', { student: 'id' }],
  ['get', '/manage/applicants/:id/batch-transfers', 'panel', 'batch_changes.manage', { student: 'id' }],
  ['put', '/manage/applicants/:id/form', 'panel', 'students.edit', { student: 'id' }],
  ['post', '/manage/applicants/:id/documents', 'panel', 'students.edit', { student: 'id' }],
  ['get', '/manage/applicants/:id/documents/:docType/file', 'panel', 'documents.view', { student: 'id' }],
  ['get', '/manage/applicants/:id/documents/:docType/link', 'panel', 'documents.view', { student: 'id' }],
  ['get', '/manage/applicants/:id/documents.zip', 'panel', 'documents.view', { student: 'id' }],
  ['get', '/manage/follow-up-statuses', 'panel', ['followups.view', 'masters.view']],
  ['get', '/manage/applicants/:id/follow-ups', 'panel', 'followups.view', { student: 'id' }],
  ['post', '/manage/applicants/:id/follow-ups', 'panel', 'followups.create', { student: 'id' }],
  ['get', '/manage/batches', 'panel', 'batches.view'],
  ['get', '/manage/batches/export.xlsx', 'panel', 'batches.view'],
  ['get', '/manage/batches/export.pdf', 'panel', 'batches.view'],
  ['post', '/manage/batches', 'panel', 'batches.create'],
  ['get', '/manage/batches/:id', 'panel', 'batches.view', { batch: 'id' }],
  ['get', '/manage/batches/:id/export.xlsx', 'panel', 'batches.export', { batch: 'id' }],
  ['get', '/manage/batches/:id/export.pdf', 'panel', 'batches.export', { batch: 'id' }],
  ['patch', '/manage/batches/:id', 'panel', 'batches.edit', { batch: 'id' }],
  ['post', '/manage/batches/:id/members', 'panel', 'batches.edit', { batch: 'id' }],
  ['post', '/manage/batches/:id/start', 'panel', 'batches.run', { batch: 'id' }],
  ['post', '/manage/batches/:id/end', 'panel', 'batches.run', { batch: 'id' }],
  ['post', '/manage/batches/:id/remove', 'panel', 'batches.remove', { batch: 'id' }],
  ['post', '/manage/batches/:id/dissolve', 'panel', 'batches.remove', { batch: 'id' }],
  ['post', '/manage/batches/:id/dissolve-approved', 'panel', 'batches.remove', { batch: 'id' }],
  ['get', '/manage/batch-removals', 'panel', 'batches.remove'],
  ['get', '/manage/batch-removals/export.xlsx', 'panel', 'batches.remove'],
  ['get', '/manage/batch-removals/export.pdf', 'panel', 'batches.remove'],
  ['get', '/manage/settings/batch-removals', 'panel', null],
  ['put', '/manage/settings/batch-removals', 'super', null],
  ['get', '/manage/settings/batch-sizes', 'panel', ['batches.create', 'batches.edit', 'batches.size', 'settings.view']],
  ['get', '/manage/centres/:centreId/settings/batch', 'panel', ['settings.view', 'batches.size'], { centre: 'centreId' }],
  ['put', '/manage/centres/:centreId/settings/batch', 'panel', ['settings.edit', 'batches.size'], { centre: 'centreId' }],
  ['get', '/manage/centres/:centreId/settings/support', 'panel', 'settings.view', { centre: 'centreId' }],
  ['put', '/manage/centres/:centreId/settings/support', 'panel', 'settings.edit', { centre: 'centreId' }],
  ['get', '/manage/centres/:centreId/settings/welcome', 'panel', 'settings.view', { centre: 'centreId' }],
  ['put', '/manage/centres/:centreId/settings/welcome', 'panel', 'settings.edit', { centre: 'centreId' }],
  ['get', '/manage/centres/:centreId/settings/help', 'panel', 'settings.view', { centre: 'centreId' }],
  ['put', '/manage/centres/:centreId/settings/help', 'panel', 'settings.edit', { centre: 'centreId' }],
  /* The officers' approval chain (docs/OFFICER_APPROVALS.md). */
  ...(['/summary', '/dashboard', '/applications', '/applications/export.xlsx', '/applications/export.pdf', '/applications/:id', '/applications/:id/documents/:code', '/batches', '/batches/export.xlsx', '/batches/export.pdf', '/batches/:id', '/districts', '/centres', '/genders', '/chain', '/head-office'].map(
    (p): Row => ['get', `/manage/officer${p}`, 'panel', ['officer.view', 'officer.division', 'officer.coep', 'officer.head_office']],
  )),
  ...(['/approve', '/batches/:id/approve', '/applications/:id/approve', '/applications/:id/reject'].map(
    (p): Row => ['post', `/manage/officer${p}`, 'panel', ['officer.division', 'officer.coep', 'officer.head_office']],
  )),
  ['put', '/manage/officer/chain', 'super', null],
  ['put', '/manage/officer/head-office', 'super', null],
  ['get', '/manage/officer/officers', 'super', null],
  ['put', '/manage/officer/officers/:userId/districts', 'super', null],
  /* Approval date edit (docs/APPROVAL_DATE_EDIT.md): 404 to the Super Admin too while its switch is off. */
  ['get', '/manage/officer/approval-dates/levels', 'super', null],
  ['post', '/manage/officer/approval-dates/preview', 'super', null],
  ['post', '/manage/officer/approval-dates/apply', 'super', null],
  ['post', '/manage/officer/approval-dates/preview.pdf', 'super', null],
  ['get', '/manage/notifications', 'panel', 'final_approved.view'],
  ['post', '/manage/notifications/read', 'panel', 'final_approved.view'],
  /* Forms filled at the centre, and the students' own sign-up. */
  ['post', '/manage/applicants/new', 'panel', 'students.create'],
  ['get', '/manage/applicants/:id/draft', 'panel', 'students.create'],
  ['put', '/manage/applicants/:id/draft/steps/:step', 'panel', 'students.create'],
  ['post', '/manage/applicants/:id/draft/documents', 'panel', 'students.create'],
  ['delete', '/manage/applicants/:id/draft/documents/:docType', 'panel', 'students.create'],
  ['get', '/manage/applicants/:id/draft/documents/:docType/file', 'panel', 'students.create'],
  ['post', '/manage/applicants/:id/draft/submit', 'panel', 'students.create'],
  ['get', '/manage/settings/registration', 'panel', null],
  ['put', '/manage/settings/registration', 'super', null],
  ['get', '/manage/settings/apply-now', 'super', null],
  ['put', '/manage/settings/apply-now', 'super', null],
  /* External Integration: the Super Admin's list of other people's credentials (never a permission), and one's own buttons. */
  ['get', '/manage/integrations', 'super', null],
  ['get', '/manage/integrations/:id', 'super', null],
  ['post', '/manage/integrations', 'super', null],
  ['patch', '/manage/integrations/:id', 'super', null],
  ['patch', '/manage/integrations/:id/status', 'super', null],
  ['delete', '/manage/integrations/:id', 'super', null],
  ['get', '/manage/me/apps', 'panel', null],
  ['post', '/manage/me/apps/:id/open', 'panel', null],
];
const declared = () => panelApis.flatMap((a) => a.endpoints);
const address = (path: string, ids: { id?: string; centreId?: string } = {}) =>
  `${BASE}${path
    .replace(':id', ids.id ?? UNKNOWN_ID)
    .replace(':centreId', ids.centreId ?? UNKNOWN_ID)
    .replace(':docType', 'PHOTO')}`;
type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
const call = (method: string, url: string, token?: string) => {
  const r = supertest(app)[method as Method](url);
  return token ? r.set('Authorization', `Bearer ${token}`) : r;
};
const anyOf = (can: Row[3]) => [can ?? []].flat();

let admin: TestPanelUser;
let viewer: TestPanelUser;
beforeAll(async () => {
  /* Its endpoint is 404 to everyone while this is off (docs/DISSOLVE_APPROVED_BATCH.md); here its guards are checked. */
  (env as { DISSOLVE_APPROVED_BATCH: boolean }).DISSOLVE_APPROVED_BATCH = true;
  await resetDatabase();
  admin = await makePanelUser('ADMIN');
  viewer = await makePanelUser('VIEWER');
});
afterAll(() => {
  (env as { DISSOLVE_APPROVED_BATCH: boolean }).DISSOLVE_APPROVED_BATCH = false;
  return closeDatabase();
});

describe('who may call the panel', () => {
  it('has the 122 endpoints of the panel, each with its guard, permissions and scope', () => {
    const shown = (list: Row[]) => list.map((e) => JSON.stringify(e.slice(0, 4).concat(e[4] ? [e[4]] : []))).sort();
    expect(shown(declared().map((e) => [e.method, e.path, e.auth, e.can ?? null, e.scope] as Row))).toEqual(shown(ENDPOINTS));
    expect(ENDPOINTS).toHaveLength(122);
  });

  it.each(ENDPOINTS.filter(([, , auth]) => auth !== 'public'))('%s %s needs a panel session', async (method, path) => {
    const none = await call(method, address(path));
    expect(none.status).toBe(401);
    expect(none.body).toMatchObject({ success: false, message: 'Please log in to continue.', error: { code: 'UNAUTHORIZED' } });
    /* A student's session is of another audience, whoever the student is. */
    const student = await makeAccount();
    const other = await call(method, address(path), student.token);
    expect(other.status).toBe(401);
    expect(other.body).toMatchObject({ message: 'Your session has expired. Please log in again.' });
    expect((await call(method, address(path), 'not-a-token')).status).toBe(401);
  });

  it.each(ENDPOINTS.filter(([, , auth]) => auth === 'super'))('%s %s is the Super Admin’s only', async (method, path) => {
    /* Not even a user given every permission of the catalogue. */
    const all = await makePanelUser({ permissions: [...PERMISSIONS] });
    const res = await call(method, address(path), all.token);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ message: SUPER_ONLY, error: { code: 'FORBIDDEN' } });
  });

  it.each(ENDPOINTS.filter(([, , , can]) => can))(
    '%s %s needs its permission (403 NOT_ALLOWED); a denial of the user’s own wins over the role',
    async (method, path, _auth, can) => {
      const needed = anyOf(can);
      const others = PERMISSIONS.filter((p) => !needed.includes(p));
      const without = await makePanelUser({ permissions: others });
      const refused = await call(method, address(path), without.token);
      expect(refused.status).toBe(403);
      expect(refused.body).toMatchObject({ success: false, message: NOT_ALLOWED, error: { code: 'FORBIDDEN' } });
      /* The role has it, the user's own denial takes it away. */
      const denied = await makePanelUser({ permissions: [...PERMISSIONS] });
      await pool.query(
        `INSERT INTO user_permissions (user_id, permission, allowed) SELECT $1, x, false FROM unnest($2::text[]) AS x`,
        [denied.id, needed],
      );
      expect((await call(method, address(path), denied.token)).status).toBe(403);
      /*
       * Any one of them is enough: past the permission check (whatever the record, body or a setting then says: the removal
       * records answer 403 RECORDS_OFF while the Super Admin has them switched off).
       */
      for (const one of needed) {
        const granted = await makePanelUser({ permissions: [] });
        await pool.query(`INSERT INTO user_permissions (user_id, permission, allowed) VALUES ($1, $2, true)`, [granted.id, one]);
        const res = await call(method, address(path), granted.token);
        expect([path, one, res.status === 403 ? res.body.error?.code : res.status]).not.toEqual([path, one, 'FORBIDDEN']);
      }
    },
  );

  it.each(ENDPOINTS.filter(([, , , , scope]) => scope))(
    '%s %s answers 404 for a record of another centre',
    async (method, path, _auth, _can, scope) => {
      const [mine, theirs] = [await makeCentre(), await makeCentre()];
      const user = await makePanelUser({ permissions: [...PERMISSIONS] }, { centres: [mine] });
      let id: string | undefined;
      if (scope && 'student' in scope) id = (await makeApplication('BATCH', { centre: theirs, by: admin })).student.id;
      /* A record in the trash, so that the restore would find it. */
      if (path.endsWith('/restore')) await pool.query(`UPDATE student_accounts SET manage_deleted_at = now() WHERE id = $1`, [id]);
      if (scope && 'batch' in scope) id = await makeBatch({ centre: theirs, by: admin });
      const res = await call(method, address(path, { id, centreId: theirs }), user.token);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      /* The Super Admin is past that check. */
      expect((await call(method, address(path, { id, centreId: theirs }), admin.token)).status).not.toBe(404);
    },
  );

  it('lets a Viewer see everything but the users and roles', async () => {
    const centre = await makeCentre();
    const { student } = await makeApplication('SUBMITTED', { centre, by: admin });
    for (const path of [
      '/manage/me',
      '/manage/summary',
      '/manage/dashboard',
      '/manage/filters',
      '/manage/applicants',
      '/manage/applicants/export.xlsx',
      `/manage/applicants/${student.id}`,
      `/manage/applicants/${student.id}/follow-ups`,
      `/manage/applicants/${student.id}/documents/PHOTO/file`,
      `/manage/applicants/${student.id}/documents.zip`,
      '/manage/batches',
      '/manage/settings/batch-sizes',
      `/manage/centres/${centre}/settings/batch`,
      `/manage/centres/${centre}/settings/support`,
      `/manage/centres/${centre}/settings/welcome`,
      `/manage/centres/${centre}/settings/help`,
      `/manage/applicants/${student.id}/returns`,
    ])
      expect([path, (await get(path, viewer.token)).status]).toEqual([path, 200]);
    for (const path of ['/manage/users', '/manage/roles', '/manage/permissions', '/manage/overview', '/manage/activity'])
      expect([path, (await get(path, viewer.token)).status]).toEqual([path, 403]);
  });

  it('reads the account on every request: a role or permission change or a deactivation works at once, a password change ends the session', async () => {
    const user = await makePanelUser('ADMIN');
    expect((await get('/manage/users', user.token)).status).toBe(200);
    await pool.query(`UPDATE panel_users SET role_id = $2 WHERE id = $1`, [user.id, await viewerRoleId(pool)]);
    expect((await get('/manage/users', user.token)).status).toBe(403);
    expect((await get('/manage/me', user.token)).body.data.role).toMatchObject({ name: 'Viewer', is_super: false });
    /* A role switched off gives nothing. */
    const role = await makeRole(['batches.view']);
    const member = await makePanelUser({ permissions: [] });
    await pool.query(`UPDATE panel_users SET role_id = $2 WHERE id = $1`, [member.id, role]);
    expect((await get('/manage/batches', member.token)).status).toBe(200);
    await pool.query(`UPDATE roles SET is_active = false WHERE id = $1`, [role]);
    expect((await get('/manage/batches', member.token)).status).toBe(403);
    expect((await get('/manage/me', member.token)).body.data.permissions).toEqual([]);
    await pool.query(`UPDATE panel_users SET password_changed_at = now() WHERE id = $1`, [user.id]);
    expect((await get('/manage/me', user.token)).status).toBe(401);
    const second = await makePanelUser('VIEWER');
    await pool.query(`UPDATE panel_users SET is_active = false WHERE id = $1`, [second.id]);
    expect((await get('/manage/me', second.token)).status).toBe(401);
    const third = await makePanelUser('VIEWER');
    await pool.query(`UPDATE panel_users SET is_active = false, deleted_at = now() WHERE id = $1`, [third.id]);
    expect((await get('/manage/me', third.token)).status).toBe(401);
  });

  it('checks who is calling before what is sent, and what is sent before the record', async () => {
    const centre = await makeCentre();
    expect((await put(`/manage/centres/${centre}/settings/batch`, viewer.token, { size: 'x' })).status).toBe(403);
    expect((await post(`/manage/applicants/${UNKNOWN_ID}/follow-ups`, admin.token, {})).status).toBe(422);
    expect((await post(`/manage/applicants/not-an-id/follow-ups`, admin.token, {})).status).toBe(404);
  });

  it('documents every endpoint with its answer and its errors', async () => {
    const doc = (await supertest(app).get('/api/openapi.json')).body as {
      paths: Record<string, Record<string, { summary: string; responses: Record<string, unknown> }>>;
    };
    for (const [method, path, auth, can] of ENDPOINTS) {
      const operation = doc.paths[path.replace(/:([A-Za-z]+)/g, '{$1}')]?.[method];
      expect([path, operation?.summary.length]).toEqual([path, expect.any(Number)]);
      if (auth === 'super' || can) expect(operation!.responses['403']).toBeDefined();
    }
  });
});
