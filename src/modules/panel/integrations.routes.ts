import { Api } from '../../http/api';
import { panelOf } from '../../http/auth';
import { created, ok } from '../../http/respond';
import {
  integrationListQuery,
  integrationParams,
  integrationStatusBody,
  newIntegrationBody,
  updateIntegrationBody,
} from './integrations.schemas';
import {
  addIntegration,
  APP_NOT_AVAILABLE,
  deleteIntegration,
  getIntegration,
  INTEGRATION_NOT_FOUND,
  listIntegrations,
  myApps,
  openApp,
  setIntegrationStatus,
  updateIntegration,
} from './integrations.service';

/*
 * External Integration (docs/EXTERNAL_INTEGRATION.md): the Super Admin's list of the external applications each panel user
 * opens signed in, and the signed-in user's own buttons. Like Users and Roles, the list is the Super Admin's only, never a
 * permission: it holds other people's credentials.
 */
export const integrationsApi = new Api('Panel: external integration');
const api = integrationsApi;

const INTEGRATION =
  'Integration { id, user: { id, name, username, email, role, is_active, deleted }, application_name, application_url, external_username, has_password, is_active, created_at, updated_at, created_by, updated_by } (never the password)';

api.get(
  '/manage/integrations',
  {
    auth: 'super',
    summary:
      "The external applications of the panel users, by user; search by the user's name, username or e-mail or the application's name; filter by user or status",
    returns: `${INTEGRATION}[]`,
    query: integrationListQuery,
  },
  async ({ res, query }) => ok(res, await listIntegrations(query)),
);

api.get(
  '/manage/integrations/:id',
  { auth: 'super', summary: 'One external application of a panel user', returns: INTEGRATION, params: integrationParams, notFound: INTEGRATION_NOT_FOUND },
  async ({ res, params }) => ok(res, await getIntegration(params.id)),
);

api.post(
  '/manage/integrations',
  {
    auth: 'super',
    summary:
      'Saves an external application against a panel user: name, https address, their e-mail and password there (encrypted), status (409: the user already has one of that name)',
    returns: INTEGRATION,
    body: newIntegrationBody,
    status: 201,
  },
  async ({ req, res, body }) => created(res, await addIntegration(req, panelOf(res), body), 'Integration saved'),
);

api.patch(
  '/manage/integrations/:id',
  {
    auth: 'super',
    summary: "Changes an external application's details; the password left out stays as it is (409: the name is taken for that user)",
    returns: INTEGRATION,
    params: integrationParams,
    notFound: INTEGRATION_NOT_FOUND,
    body: updateIntegrationBody,
  },
  async ({ req, res, params, body }) => ok(res, await updateIntegration(req, panelOf(res), params.id, body), 'Integration saved'),
);

api.patch(
  '/manage/integrations/:id/status',
  {
    auth: 'super',
    summary: 'Activates or deactivates an external application (an inactive one is not shown to its user)',
    returns: INTEGRATION,
    params: integrationParams,
    notFound: INTEGRATION_NOT_FOUND,
    body: integrationStatusBody,
  },
  async ({ req, res, params, body }) =>
    ok(
      res,
      await setIntegrationStatus(req, panelOf(res), params.id, body.is_active),
      body.is_active ? 'Integration activated' : 'Integration deactivated',
    ),
);

api.delete(
  '/manage/integrations/:id',
  {
    auth: 'super',
    summary: 'Deletes an external application of a panel user, with its saved password',
    returns: 'null',
    params: integrationParams,
    notFound: INTEGRATION_NOT_FOUND,
  },
  async ({ req, res, params }) => {
    await deleteIntegration(req, panelOf(res), params.id);
    ok(res, null, 'Integration deleted');
  },
);

api.get(
  '/manage/me/apps',
  {
    auth: 'panel',
    summary: "The signed-in user's own external applications that are on: the buttons of the panel's top bar",
    returns: '{ id, name }[]',
  },
  async ({ res }) => ok(res, await myApps(panelOf(res))),
);

api.post(
  '/manage/me/apps/:id/open',
  {
    auth: 'panel',
    summary:
      "Signs the user in to one of their own applications: asks it for a one-time sign-in link (LMS Lite's POST /api/auth/login-link) for the browser to open (404: not theirs or off; 409: the saved details are refused; 429: too many; 502: not reachable)",
    returns: '{ url, expires_at, expires_in_seconds }',
    params: integrationParams,
    notFound: APP_NOT_AVAILABLE,
  },
  async ({ req, res, params }) => ok(res, await openApp(req, panelOf(res), params.id), 'Sign-in link ready'),
);
