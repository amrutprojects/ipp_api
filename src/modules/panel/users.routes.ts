import { Api } from '../../http/api';
import { panelOf } from '../../http/auth';
import { created, ok } from '../../http/respond';
import {
  loginBody,
  newUserBody,
  passwordBody,
  updateUserBody,
  userListQuery,
  userParams,
  userStatusBody,
} from './users.schemas';
import {
  addUser,
  deleteUser,
  getUser,
  listUsers,
  login,
  profile,
  resetPassword,
  setUserStatus,
  updateUser,
} from './users.service';

/* The panel's sign-in, the signed-in user, and the panel users (the Super Admin's only). */
export const usersApi = new Api('Panel: sign-in and users');
const api = usersApi;

const USER =
  'ManageUser { id, name, username, email, mobile, role: { id, name, is_super }, all_centres, centres: { id, name, code }[], permissions: { permission, allowed }[], is_active, last_login_at, created_at, updated_at }';
const ME = '{ id, name, email, username, role: { id, name, is_super }, is_super, permissions: string[], centres: { id, name, code }[] | null, all_centres }';
const NOT_FOUND = 'User not found';

api.post(
  '/manage/auth/login',
  {
    auth: 'public',
    limited: true,
    summary: 'Signs in to the panel with the e-mail or the username (login, or email as before)',
    returns: `{ token, expires_at, admin: ${ME} }`,
    body: loginBody,
  },
  async ({ res, body }) => ok(res, await login(body), 'Logged in'),
);

api.get(
  '/manage/me',
  { auth: 'panel', summary: 'The signed-in panel user: role, permissions and centres (null = every centre)', returns: ME },
  async ({ res }) => ok(res, await profile(panelOf(res))),
);

api.get(
  '/manage/users',
  {
    auth: 'super',
    summary: 'The panel users, newest first; search by name, username, e-mail or mobile; filter by role, centre or status',
    returns: `${USER}[]`,
    query: userListQuery,
  },
  async ({ res, query }) => ok(res, await listUsers(query)),
);

api.get(
  '/manage/users/:id',
  { auth: 'super', summary: 'One panel user', returns: USER, params: userParams, notFound: NOT_FOUND },
  async ({ res, params }) => ok(res, await getUser(params.id)),
);

api.post(
  '/manage/users',
  {
    auth: 'super',
    summary: 'Adds a panel user with a role and centres (409: the e-mail or username is taken)',
    returns: USER,
    body: newUserBody,
    status: 201,
  },
  async ({ req, res, body }) => created(res, await addUser(req, panelOf(res), body), 'User added'),
);

api.patch(
  '/manage/users/:id',
  {
    auth: 'super',
    summary:
      "Changes a panel user's details, role, centres or own permissions (409: the e-mail or username is taken, one's own role or centres, the last active Super Admin)",
    returns: USER,
    params: userParams,
    notFound: NOT_FOUND,
    body: updateUserBody,
  },
  async ({ req, res, params, body }) => ok(res, await updateUser(req, panelOf(res), params.id, body), 'User saved'),
);

api.put(
  '/manage/users/:id/password',
  {
    auth: 'super',
    summary: "Sets a panel user's password; they are signed out everywhere",
    returns: 'null',
    params: userParams,
    notFound: NOT_FOUND,
    body: passwordBody,
  },
  async ({ req, res, params, body }) => {
    await resetPassword(req, panelOf(res), params.id, body.password);
    ok(res, null, 'Password changed');
  },
);

api.delete(
  '/manage/users/:id',
  {
    auth: 'super',
    summary: 'Deletes a panel user (409: oneself, or the last active Super Admin)',
    returns: 'null',
    params: userParams,
    notFound: NOT_FOUND,
  },
  async ({ req, res, params }) => {
    await deleteUser(req, panelOf(res), params.id);
    ok(res, null, 'User deleted');
  },
);

api.patch(
  '/manage/users/:id/status',
  {
    auth: 'super',
    summary: 'Activates or deactivates a panel user (409: oneself, or the last active Super Admin)',
    returns: USER,
    params: userParams,
    notFound: NOT_FOUND,
    body: userStatusBody,
  },
  async ({ req, res, params, body }) =>
    ok(
      res,
      await setUserStatus(req, panelOf(res), params.id, body.is_active),
      body.is_active ? 'User activated' : 'User deactivated',
    ),
);
