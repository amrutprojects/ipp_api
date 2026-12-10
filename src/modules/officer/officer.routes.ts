import { Api } from '../../http/api';
import { panelOf } from '../../http/auth';
import { AppError } from '../../http/errors';
import { ok } from '../../http/respond';
import type { Permission } from '../../program/permissions';
import { isOfficer } from './officer.access';
import {
  approveBody,
  approveManyBody,
  chainBody,
  dashboardQuery,
  documentParams,
  headOfficeBody,
  idParams,
  listApplicationsQuery,
  listBatchesQuery,
  officerDistrictsBody,
  rejectBody,
  userParams,
} from './officer.schemas';
import * as officer from './officer.service';
import { markRead, notifications, notificationsQuery, readBody } from './notifications.service';

/* The officers' screens (docs/OFFICER_APPROVALS.md): /manage/officer/…, the same answers as Sarthi's /ipp-approvals. */
export const officerApi = new Api('Panel: officer approval');
const api = officerApi;

const VIEW: Permission[] = ['officer.view', 'officer.division', 'officer.coep', 'officer.head_office'];
const DECIDE: Permission[] = ['officer.division', 'officer.coep', 'officer.head_office'];
const BASE = '/manage/officer';

/* The Super Admin only (the chain, the officers' districts). */
const superOnly = (res: Parameters<typeof panelOf>[0]) => {
  const user = panelOf(res);
  if (!user.isSuper) throw new AppError(403, 'Only the Super Admin can do this', 'NOT_ALLOWED');
  return user;
};
const officerOnly = (res: Parameters<typeof panelOf>[0]) => {
  const user = panelOf(res);
  if (!isOfficer(user)) throw new AppError(403, 'You are not allowed to do this', 'NOT_ALLOWED');
  return user;
};

api.get(`${BASE}/summary`, { auth: 'panel', can: VIEW, summary: 'What the user decides, and how many are in each list', returns: 'Summary' }, async ({ res }) =>
  ok(res, await officer.summary(officerOnly(res))),
);

api.get(
  `${BASE}/dashboard`,
  { auth: 'panel', can: VIEW, summary: 'The figures of the dashboard (counts only)', returns: 'Dashboard', query: dashboardQuery },
  async ({ res, query }) => ok(res, await officer.dashboard(officerOnly(res), query)),
);

api.get(
  `${BASE}/applications`,
  { auth: 'panel', can: VIEW, summary: 'The forms the user sees, by list (view)', returns: 'ApplicationRow[] with meta', query: listApplicationsQuery },
  async ({ res, query }) => {
    const { items, meta } = await officer.listApplications(officerOnly(res), query);
    ok(res, items, undefined, meta);
  },
);

api.get(
  `${BASE}/applications/:id`,
  { auth: 'panel', can: VIEW, summary: 'One form with its fields, documents and history', returns: 'ApplicationDetail', params: idParams },
  async ({ res, params }) => ok(res, await officer.application(officerOnly(res), params.id)),
);

api.get(
  `${BASE}/applications/:id/documents/:code`,
  { auth: 'panel', can: VIEW, summary: 'A document of a form the user sees', params: documentParams, file: 'application/octet-stream' },
  async ({ res, params }) => officer.document(officerOnly(res), res, params.id, params.code),
);

api.post(
  `${BASE}/approve`,
  { auth: 'panel', can: DECIDE, summary: 'Approves the given forms that are the user’s to decide now; skips the rest', returns: 'DecidedMany', body: approveManyBody },
  async ({ req, res, body }) => {
    const done = await officer.approveMany(req, officerOnly(res), body.ids, body.reason ?? null);
    ok(res, done, `${done.approved} approved`);
  },
);

api.post(
  `${BASE}/batches/:id/approve`,
  { auth: 'panel', can: DECIDE, summary: 'Approves every form of the batch that is the user’s to decide now', returns: 'DecidedMany', params: idParams, body: approveBody },
  async ({ req, res, params, body }) => {
    const done = await officer.approveBatch(req, officerOnly(res), params.id, body.reason ?? null);
    ok(res, done, `${done.approved} approved`);
  },
);

api.post(
  `${BASE}/applications/:id/approve`,
  { auth: 'panel', can: DECIDE, summary: 'Approves the form (to the next level that is on)', returns: 'ApplicationDetail', params: idParams, body: approveBody },
  async ({ req, res, params, body }) => ok(res, await officer.approve(req, officerOnly(res), params.id, body.reason ?? null), 'Approved'),
);

api.post(
  `${BASE}/applications/:id/reject`,
  { auth: 'panel', can: DECIDE, summary: 'Rejects the form (back one level that is on, or to the Auditor)', returns: 'ApplicationDetail', params: idParams, body: rejectBody },
  async ({ req, res, params, body }) => ok(res, await officer.reject(req, officerOnly(res), params.id, body.reason), 'Rejected'),
);

api.get(
  `${BASE}/batches`,
  { auth: 'panel', can: VIEW, summary: 'The batches of which the user sees a form', returns: 'BatchRow[] with meta', query: listBatchesQuery },
  async ({ res, query }) => {
    const { items, meta } = await officer.listBatches(officerOnly(res), query);
    ok(res, items, undefined, meta);
  },
);

api.get(
  `${BASE}/batches/:id`,
  { auth: 'panel', can: VIEW, summary: 'One batch', returns: 'BatchRow', params: idParams },
  async ({ res, params }) => ok(res, await officer.batch(officerOnly(res), params.id)),
);

api.get(`${BASE}/districts`, { auth: 'panel', can: VIEW, summary: 'Active districts', returns: 'District[]' }, async ({ res }) => {
  officerOnly(res);
  ok(res, await officer.districts());
});

api.get(`${BASE}/centres`, { auth: 'panel', can: VIEW, summary: 'Centres for the filter: every active centre, and any centre that has a batch', returns: 'Centre[]' }, async ({ res }) => {
  officerOnly(res);
  ok(res, await officer.centres());
});

api.get(`${BASE}/chain`, { auth: 'panel', can: VIEW, summary: 'The officers’ levels that are on', returns: 'Chain' }, async ({ res }) => {
  officerOnly(res);
  ok(res, await officer.chainState());
});

api.put(
  `${BASE}/chain`,
  { auth: 'super', summary: 'Switches officers’ levels on or off (Super Admin); waiting forms move on', returns: 'Chain with moved', body: chainBody },
  async ({ req, res, body }) => {
    const s = await officer.setChain(req, superOnly(res), body);
    ok(res, s, s.moved ? `Saved; ${s.moved} forms moved` : 'Saved');
  },
);

api.get(`${BASE}/head-office`, { auth: 'panel', can: VIEW, summary: 'Head Office approval: on or off', returns: 'HeadOffice' }, async ({ res }) => {
  officerOnly(res);
  ok(res, await officer.headOfficeState());
});

api.put(
  `${BASE}/head-office`,
  { auth: 'super', summary: 'Switches Head Office approval (Super Admin)', returns: 'HeadOffice with moved', body: headOfficeBody },
  async ({ req, res, body }) => ok(res, await officer.setHeadOffice(req, superOnly(res), body.enabled), 'Saved'),
);

api.get(`${BASE}/officers`, { auth: 'super', summary: 'The Divisional Officers and their districts (Super Admin)', returns: 'Officers' }, async ({ res }) => {
  superOnly(res);
  ok(res, await officer.officers());
});

api.put(
  `${BASE}/officers/:userId/districts`,
  { auth: 'super', summary: 'Replaces a Divisional Officer’s districts (Super Admin)', returns: 'Officer', params: userParams, body: officerDistrictsBody },
  async ({ req, res, params, body }) =>
    ok(res, await officer.setOfficerDistricts(req, superOnly(res), params.userId, body.districtIds), 'Saved'),
);

/* ------------------------------------------------------------------------------------------- the Auditor's bell */

api.get(
  '/manage/notifications',
  { auth: 'panel', can: 'final_approved.view', summary: 'What the centre is told: forms of its batches finally approved', returns: 'Notification[] with meta { unread }', query: notificationsQuery },
  async ({ res, query }) => {
    const { items, meta } = await notifications(panelOf(res), query);
    ok(res, items, undefined, meta);
  },
);

api.post(
  '/manage/notifications/read',
  { auth: 'panel', can: 'final_approved.view', summary: 'Marks notifications read (no ids = all)', returns: '{ unread }', body: readBody },
  async ({ res, body }) => ok(res, await markRead(panelOf(res), body.ids ?? null)),
);
