import { z } from 'zod';
import { Api } from '../../http/api';
import { panelOf } from '../../http/auth';
import { ok } from '../../http/respond';
import { uuid } from '../../lib/text';
import { helpSettings, rejectionSettings, supportSettings, welcomeSettings } from '../../program/settings';
import { batchSizeBody, helpBody, rejectionBody, supportBody, welcomeBody } from './settings.schemas';
import { batchRules, batchSizes, CENTRE_NOT_FOUND, centreOf, saveSettings } from './settings.service';

/*
 * The settings the panel edits, one set per centre: settings.view reads them, settings.edit saves them, each only for the
 * user's centres (another centre is answered 404). Students get their centre's with GET /options.
 */
export const settingsApi = new Api('Panel: settings');
const api = settingsApi;

const params = z.object({ centreId: uuid('Centre') });
const read = { auth: 'panel', can: 'settings.view', scope: { centre: 'centreId' }, params, notFound: CENTRE_NOT_FOUND } as const;
const edit = { auth: 'panel', can: 'settings.edit', scope: { centre: 'centreId' }, params, notFound: CENTRE_NOT_FOUND } as const;

api.get(
  '/manage/settings/batch-sizes',
  {
    auth: 'panel',
    can: ['batches.create', 'batches.edit', 'batches.size', 'settings.view'],
    summary: "The size of a new batch at each of the user's centres",
    returns: '{ centres: { centre_id, name, size }[], district_required }',
  },
  async ({ res }) => ok(res, await batchSizes(panelOf(res).centres)),
);

api.get(
  '/manage/centres/:centreId/settings/batch',
  {
    ...read,
    can: ['settings.view', 'batches.size'],
    summary: "How many students a new batch of the centre has",
    returns: '{ size, updated_at, updated_by, district_required } (updated_at null = never saved: the default)',
  },
  async ({ res, params }) => ok(res, await batchRules(await centreOf(params.centreId))),
);
api.put(
  '/manage/centres/:centreId/settings/batch',
  {
    ...edit,
    /* "Batches: Set the batch size" changes this setting alone, at the user's centres. */
    can: ['settings.edit', 'batches.size'],
    summary: "Sets how many students a new batch of the centre has (existing batches keep theirs)",
    returns: 'as GET',
    body: batchSizeBody,
  },
  async ({ req, res, params, body }) => {
    const centre = await centreOf(params.centreId);
    await saveSettings(req, panelOf(res), centre, 'batch', { size: body.size });
    ok(res, await batchRules(centre), 'Batch size saved');
  },
);

api.get(
  '/manage/centres/:centreId/settings/support',
  { ...read, summary: "The contact line the centre's students see", returns: '{ message, email, mobile, updated_at, updated_by }' },
  async ({ res, params }) => ok(res, await supportSettings(await centreOf(params.centreId))),
);
api.put(
  '/manage/centres/:centreId/settings/support',
  {
    ...edit,
    summary: "Saves the contact line the centre's students see",
    returns: '{ message, email, mobile, updated_at, updated_by }',
    body: supportBody,
  },
  async ({ req, res, params, body }) => {
    const centre = await centreOf(params.centreId);
    await saveSettings(req, panelOf(res), centre, 'support', {
      message: body.message,
      email: body.email ?? null,
      mobile: body.mobile ?? null,
    });
    ok(res, await supportSettings(centre), 'Support contact saved');
  },
);

api.get(
  '/manage/centres/:centreId/settings/welcome',
  {
    ...read,
    summary: "The dialog shown once an account of the centre's students is created",
    returns: '{ enabled, title, message, button_label, updated_at, updated_by }',
  },
  async ({ res, params }) => ok(res, await welcomeSettings(await centreOf(params.centreId))),
);
api.put(
  '/manage/centres/:centreId/settings/welcome',
  {
    ...edit,
    summary: 'Saves the dialog shown once an account is created',
    returns: '{ enabled, title, message, button_label, updated_at, updated_by }',
    body: welcomeBody,
  },
  async ({ req, res, params, body }) => {
    const centre = await centreOf(params.centreId);
    await saveSettings(req, panelOf(res), centre, 'welcome', body);
    ok(res, await welcomeSettings(centre), 'Welcome message saved');
  },
);

api.get(
  '/manage/centres/:centreId/settings/help',
  { ...read, summary: "The centre's Help button contact details", returns: '{ enabled, title, intro, fields, updated_at, updated_by }' },
  async ({ res, params }) => ok(res, await helpSettings(await centreOf(params.centreId))),
);
api.put(
  '/manage/centres/:centreId/settings/help',
  {
    ...edit,
    summary: "Saves the centre's Help button contact details (blank rows are dropped)",
    returns: '{ enabled, title, intro, fields, updated_at, updated_by }',
    body: helpBody,
  },
  async ({ req, res, params, body }) => {
    const centre = await centreOf(params.centreId);
    await saveSettings(req, panelOf(res), centre, 'help', { ...body, fields: body.fields.filter((f) => f.label && f.value) });
    ok(res, await helpSettings(centre), 'Help contact saved');
  },
);

api.get(
  '/manage/centres/:centreId/settings/rejection',
  {
    ...read,
    summary: "Whether a submitted form of the centre's students can be sent back to the candidate (e-mail, correction, resubmission)",
    returns: '{ enabled, updated_at, updated_by }',
  },
  async ({ res, params }) => ok(res, await rejectionSettings(await centreOf(params.centreId))),
);
api.put(
  '/manage/centres/:centreId/settings/rejection',
  {
    ...edit,
    summary:
      'Switches "Enable Rejection Email Notification and Resubmission" on or off for the centre. Forms already with their candidate stay there until resubmitted.',
    returns: '{ enabled, updated_at, updated_by }',
    body: rejectionBody,
  },
  async ({ req, res, params, body }) => {
    const centre = await centreOf(params.centreId);
    await saveSettings(req, panelOf(res), centre, 'rejection', { enabled: body.enabled });
    ok(
      res,
      await rejectionSettings(centre),
      body.enabled ? 'Rejection email and resubmission switched on' : 'Rejection email and resubmission switched off',
    );
  },
);
