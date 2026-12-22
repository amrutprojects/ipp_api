import { Readable } from 'node:stream';
import { Api } from '../../http/api';
import { panelOf } from '../../http/auth';
import { PDF_MIME } from '../../lib/pdf';
import { ok } from '../../http/respond';
import { APPROVAL_LEVEL_NAME } from '../../program/approval';
import { disposition, send } from '../panel/files.service';
import { previewBody } from './approval-dates.schemas';
import * as dates from './approval-dates.service';

/*
 * Approval date edit (docs/APPROVAL_DATE_EDIT.md): the Super Admin changes the real date and time a batch was approved at an
 * officer level. Every route is the Super Admin's and only exists while env.APPROVAL_DATE_EDIT is on — the service answers 404
 * when it is off, so with the switch off the routes are not there. Preview and the PDF read only; apply changes the data.
 */
export const approvalDatesApi = new Api('Panel: approval dates');
const api = approvalDatesApi;
const BASE = '/manage/officer/approval-dates';

api.get(
  `${BASE}/levels`,
  { auth: 'super', summary: 'The officer levels whose approval date may be changed (Super Admin)', returns: '{ levels: { level, name }[] }' },
  ({ res }) => {
    dates.assertEnabled();
    ok(res, { levels: dates.EDITABLE_LEVELS.map((level) => ({ level, name: APPROVAL_LEVEL_NAME[level] })) });
  },
);

api.post(
  `${BASE}/preview`,
  {
    auth: 'super',
    summary: 'What changing the approval date would change: approval_events, applications.stage_updated_at, audit_logs, and what it refuses (read only)',
    returns: 'Preview',
    body: previewBody,
  },
  async ({ res, body }) => ok(res, await dates.preview(body)),
);

api.post(
  `${BASE}/apply`,
  {
    auth: 'super',
    summary: 'Changes the real approval date and time of the batch at the level (Super Admin); 409 with the reasons if it cannot',
    returns: 'Applied',
    body: previewBody,
  },
  async ({ res, body }) => ok(res, await dates.apply(panelOf(res), body), 'Approval date changed'),
);

api.post(
  `${BASE}/preview.pdf`,
  { auth: 'super', summary: 'The preview as a printable PDF (Super Admin)', body: previewBody, file: PDF_MIME },
  async ({ res, body }) => {
    const { fileName, data } = await dates.previewPdf(body);
    await send(res, Readable.from(data), PDF_MIME, disposition('attachment', fileName));
  },
);
