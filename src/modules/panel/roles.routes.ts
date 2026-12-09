import { Api } from '../../http/api';
import { panelOf } from '../../http/auth';
import { created, ok } from '../../http/respond';
import { newRoleBody, roleParams, updateRoleBody } from './roles.schemas';
import { addRole, deleteRole, getRole, listRoles, permissionCatalogue, updateRole } from './roles.service';

/* Roles and the permission catalogue: the Super Admin's only. */
export const rolesApi = new Api('Panel: roles and permissions');
const api = rolesApi;

const ROLE = 'Role { id, name, description, is_super, is_active, permissions: string[], users, active_users, created_at, updated_at }';
const NOT_FOUND = 'Role not found';

api.get(
  '/manage/permissions',
  {
    auth: 'super',
    summary: 'The permission catalogue by module (centre_wise = only the data of the user’s centres)',
    returns: '{ key, label, centre_wise, actions: { key, action, label }[] }[]',
  },
  ({ res }) => ok(res, permissionCatalogue()),
);

api.get('/manage/roles', { auth: 'super', summary: "The roles, the Super Admin's first", returns: `${ROLE}[]` }, async ({ res }) =>
  ok(res, await listRoles()),
);

api.get(
  '/manage/roles/:id',
  { auth: 'super', summary: 'One role', returns: ROLE, params: roleParams, notFound: NOT_FOUND },
  async ({ res, params }) => ok(res, await getRole(params.id)),
);

api.post(
  '/manage/roles',
  { auth: 'super', summary: 'Adds a role (409: the name is taken)', returns: ROLE, body: newRoleBody, status: 201 },
  async ({ req, res, body }) => created(res, await addRole(req, panelOf(res), body), 'Role added'),
);

api.patch(
  '/manage/roles/:id',
  {
    auth: 'super',
    summary: "Changes a role's name, description, status or permissions (409: the Super Admin's role, the name is taken)",
    returns: ROLE,
    params: roleParams,
    notFound: NOT_FOUND,
    body: updateRoleBody,
  },
  async ({ req, res, params, body }) => ok(res, await updateRole(req, panelOf(res), params.id, body), 'Role saved'),
);

api.delete(
  '/manage/roles/:id',
  {
    auth: 'super',
    summary: "Deletes a role (409: the Super Admin's role, or users still have it)",
    returns: 'null',
    params: roleParams,
    notFound: NOT_FOUND,
  },
  async ({ req, res, params }) => {
    await deleteRole(req, panelOf(res), params.id);
    ok(res, null, 'Role deleted');
  },
);
