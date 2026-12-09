import { z } from 'zod';
import { Api } from '../../http/api';
import { panelOf } from '../../http/auth';
import { ok } from '../../http/respond';
import { uuid } from '../../lib/text';
import { batchOptions, batchTransfers, transferStudent } from './batch-transfer.service';
import { STUDENT_NOT_FOUND, studentParams } from './common';
import { clearHistory } from './history.service';

export const historyApi = new Api('Panel: Clear History and Change Batch');
const api = historyApi;

api.post(
  '/manage/applicants/:id/history/clear',
  {
    auth: 'panel', can: 'batch_changes.manage', scope: { student: 'id' },
    summary:
      "Clears (soft) the approval and rejection history of a form that is back with the Auditor, at every level, in IPP and Sarthi; the stage, batch, form, documents, open return and batch transfers stay (409 NOT_ALLOWED_NOW with the reason when it cannot be cleared now)",
    returns: '{ events, returns }: how many history rows were cleared',
    params: studentParams,
    notFound: STUDENT_NOT_FOUND,
    body: z.object({}).strict(),
  },
  async ({ req, res, params }) => ok(res, await clearHistory(req, panelOf(res), params.id), 'Approval history cleared'),
);

api.get(
  '/manage/applicants/:id/batch-options',
  {
    auth: 'panel', can: 'batch_changes.manage', scope: { student: 'id' },
    summary:
      "The student's batch now and the batches they may be moved to: of the student's district (their form's, else their batch's), not started, a free place by their saved size (409 NOT_ALLOWED_NOW when Change Batch is not allowed now)",
    returns: '{ district: { id, name }, current: BatchOption, options: BatchOption[] }',
    params: studentParams,
    notFound: STUDENT_NOT_FOUND,
  },
  async ({ res, params }) => ok(res, await batchOptions(params.id)),
);

api.post(
  '/manage/applicants/:id/batch',
  {
    auth: 'panel', can: 'batch_changes.manage', scope: { student: 'id' },
    summary:
      "Moves a student who is back with the Auditor to another batch of the student's district (Change Batch); the approval history is not touched; 409 when the batch is full, started, of another district, the same, or the move is not allowed now",
    returns: '{ from: { id, name }, to: { id, name } }',
    params: studentParams,
    notFound: STUDENT_NOT_FOUND,
    body: z.object({ batch_id: uuid('Batch') }).strict(),
  },
  async ({ req, res, params, body }) =>
    ok(res, await transferStudent(req, panelOf(res), params.id, body.batch_id.toLowerCase()), 'Student moved to the batch'),
);

api.get(
  '/manage/applicants/:id/batch-transfers',
  {
    auth: 'panel', can: 'batch_changes.manage', scope: { student: 'id' },
    summary: "The student's moves between batches, oldest first (ADMIN only)",
    returns: '{ id, original_batch, from_batch, to_batch: { id, code, name }, by, at }[]',
    params: studentParams,
    notFound: STUDENT_NOT_FOUND,
  },
  async ({ res, params }) => ok(res, await batchTransfers(params.id)),
);
