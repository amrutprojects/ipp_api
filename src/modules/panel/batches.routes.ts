import { Readable } from 'node:stream';
import { Api } from '../../http/api';
import { panelOf } from '../../http/auth';
import { finalShownAs, shownBatch } from '../../program/final-view';
import { created, ok } from '../../http/respond';
import { XLSX_MIME } from '../../lib/xlsx';
import { batchExport } from './batch-export.service';
import { addMembersBody, batchListQuery, batchParams, batchRunBody, createBatchBody, updateBatchBody } from './batches.schemas';
import { addMembers, batch, createBatch, endBatch, listBatches, startBatch, updateBatch } from './batches.service';
import { disposition, send } from './files.service';

export const batchesApi = new Api('Panel: batches');
const api = batchesApi;
const NOT_FOUND = 'Batch not found';
/* A batch as the user sees it: the final approval only with "Final approved candidates: View" (program/final-view.ts). */
type Shown = Parameters<typeof shownBatch>[0];
const shown = async <B extends Shown>(res: Parameters<typeof panelOf>[0], b: B): Promise<B> => shownBatch(b, await finalShownAs(panelOf(res)));

api.get(
  '/manage/batches',
  {
    auth: 'panel', can: 'batches.view',
    summary: 'The batches, newest first; search by code, name, center or district',
    returns: 'Batch[] (sync: whether Sarthi has it), with meta { page, limit, total, totalPages, size: the default batch size }',
    query: batchListQuery,
  },
  async ({ res, query }) => {
    const { items, meta } = await listBatches(query, panelOf(res));
    const as = await finalShownAs(panelOf(res));
    ok(res, items.map((b) => shownBatch(b, as)), undefined, meta);
  },
);

api.post(
  '/manage/batches',
  {
    auth: 'panel', can: 'batches.create',
    summary:
      'Makes a batch of approved students of one district, at most as many as its batch size (fewer leaves free places), and sends it to the Divisional Officer',
    returns: 'BatchDetail',
    body: createBatchBody,
    status: 201,
  },
  async ({ req, res, body }) =>
    created(res, await shown(res, await createBatch(req, panelOf(res), body)), 'Batch created and sent to the Divisional Officer'),
);

api.get(
  '/manage/batches/:id',
  { auth: 'panel', can: 'batches.view', scope: { batch: 'id' }, summary: 'One batch with its students', returns: 'BatchDetail', params: batchParams, notFound: NOT_FOUND },
  async ({ res, params }) => ok(res, await shown(res, await batch(params.id))),
);

api.get(
  '/manage/batches/:id/export.xlsx',
  {
    auth: 'panel', can: 'batches.export', scope: { batch: 'id' },
    summary:
      'The batch as an Excel workbook: its saved details, then one row per student with each registration field (every active one, and a switched-off one a student of the batch answered) and Yes / No for each document',
    file: XLSX_MIME,
    params: batchParams,
    notFound: NOT_FOUND,
  },
  async ({ res, params }) => {
    const { fileName, data } = await batchExport(params.id);
    await send(res, Readable.from(data), XLSX_MIME, disposition('attachment', fileName));
  },
);

api.patch(
  '/manage/batches/:id',
  {
    auth: 'panel', can: 'batches.edit', scope: { batch: 'id' },
    summary:
      'Changes the name, center, dates, delivery mode or technology of a batch (its students change only by Change Batch and Add Candidates)',
    returns: 'BatchDetail',
    params: batchParams,
    notFound: NOT_FOUND,
    body: updateBatchBody,
  },
  async ({ req, res, params, body }) => ok(res, await shown(res, await updateBatch(req, panelOf(res), params.id, body)), 'Batch saved'),
);

api.post(
  '/manage/batches/:id/members',
  {
    auth: 'panel', can: 'batches.edit', scope: { batch: 'id' },
    summary:
      'Add Candidates: fills the free places of a batch that has not started with approved students waiting for a batch, of its district, every document verified (409 beyond its saved size), and sends them to the Divisional Officer',
    returns: 'BatchDetail',
    params: batchParams,
    notFound: NOT_FOUND,
    body: addMembersBody,
  },
  async ({ req, res, params, body }) =>
    ok(res, await shown(res, await addMembers(req, panelOf(res), params.id, body.ids)), 'Candidates added and sent to the Divisional Officer'),
);

api.post(
  '/manage/batches/:id/start',
  {
    auth: 'panel', can: 'batches.run', scope: { batch: 'id' },
    limited: true,
    summary:
      'Starts the batch at the given date and time, once it is complete (students = its saved size) and every student of it is final approved (409 says why not); the e-mail and password of the signed-in user confirm it (422 when wrong)',
    returns: 'BatchDetail',
    params: batchParams,
    notFound: NOT_FOUND,
    body: batchRunBody,
  },
  async ({ req, res, params, body }) => ok(res, await shown(res, await startBatch(req, panelOf(res), params.id, body)), 'Batch started'),
);

api.post(
  '/manage/batches/:id/end',
  {
    auth: 'panel', can: 'batches.run', scope: { batch: 'id' },
    limited: true,
    summary:
      'Ends an ongoing batch at the given date and time; the e-mail and password of the signed-in user confirm it (422 when wrong)',
    returns: 'BatchDetail',
    params: batchParams,
    notFound: NOT_FOUND,
    body: batchRunBody,
  },
  async ({ req, res, params, body }) => ok(res, await shown(res, await endBatch(req, panelOf(res), params.id, body)), 'Batch ended'),
);
