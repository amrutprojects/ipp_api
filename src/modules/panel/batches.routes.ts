import { Readable } from 'node:stream';
import { Api } from '../../http/api';
import { panelOf } from '../../http/auth';
import { finalShownAs, shownBatch } from '../../program/final-view';
import { created, ok } from '../../http/respond';
import { PDF_MIME } from '../../lib/pdf';
import { XLSX_MIME } from '../../lib/xlsx';
import { batchExport, batchPdf } from './batch-export.service';
import {
  addMembersBody,
  batchListQuery,
  batchParams,
  batchPdfQuery,
  batchRunBody,
  batchStartBody,
  createBatchBody,
  updateBatchBody,
} from './batches.schemas';
import { addMembers, batch, createBatch, endBatch, listBatches, startBatch, updateBatch } from './batches.service';
import { disposition, send } from './files.service';
import { batchesExcel, batchesPdf } from './list-exports.service';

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
    summary:
      'The batches, newest first; search by code, name, center or district; filter by centre, district, technology, delivery mode, status, capacity, where the students are, rejected students, day created and start date',
    returns: 'Batch[], with meta { page, limit, total, totalPages, size: the default batch size }',
    query: batchListQuery,
  },
  async ({ res, query }) => {
    const as = await finalShownAs(panelOf(res));
    const { items, meta } = await listBatches(query, panelOf(res), as);
    ok(res, items.map((b) => shownBatch(b, as)), undefined, meta);
  },
);

api.post(
  '/manage/batches',
  {
    auth: 'panel', can: 'batches.create',
    summary:
      'Makes a batch of approved students of one district, exactly as many as the batch size of its centre (422 when fewer or more), with its start and end dates (both required, the end after the start; 422 otherwise), and sends it to the first officer level that is on',
    returns: 'BatchDetail',
    body: createBatchBody,
    status: 201,
  },
  async ({ req, res, body }) =>
    created(res, await shown(res, await createBatch(req, panelOf(res), body)), 'Batch created and sent for officer approval'),
);

/* Every batch of the list as filtered (not only the page in view); before /manage/batches/:id, which would take the name. */
api.get(
  '/manage/batches/export.xlsx',
  {
    auth: 'panel', can: 'batches.view',
    summary:
      'Every batch of the Batches list as filtered (the same filters), as an Excel workbook of all its columns (IPP_Batches_YYYY-MM-DD.xlsx)',
    file: XLSX_MIME,
    query: batchListQuery,
  },
  async ({ res, query }) => {
    const { fileName, data } = await batchesExcel(query, panelOf(res), await finalShownAs(panelOf(res)));
    await send(res, Readable.from(data), XLSX_MIME, disposition('attachment', fileName));
  },
);

api.get(
  '/manage/batches/export.pdf',
  {
    auth: 'panel', can: 'batches.view',
    summary:
      'Every batch of the Batches list as filtered, as a PDF list of the columns the page shows (IPP_Batches_YYYY-MM-DD.pdf; 409 EXPORT_TOO_LARGE past 10,000 rows)',
    file: PDF_MIME,
    query: batchListQuery,
  },
  async ({ res, query }) => {
    const { fileName, data } = await batchesPdf(query, panelOf(res), await finalShownAs(panelOf(res)));
    await send(res, Readable.from(data), PDF_MIME, disposition('attachment', fileName));
  },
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

api.get(
  '/manage/batches/:id/export.pdf',
  {
    auth: 'panel', can: 'batches.export', scope: { batch: 'id' },
    summary:
      "The batch's students as a PDF: layout=list (the default) a table of the main columns, layout=details a block per student with every registration field and its documents; the batch's details head it",
    file: PDF_MIME,
    params: batchParams,
    query: batchPdfQuery,
    notFound: NOT_FOUND,
  },
  async ({ res, params, query }) => {
    const { fileName, data } = await batchPdf(params.id, query.layout, await finalShownAs(panelOf(res)));
    await send(res, Readable.from(data), PDF_MIME, disposition('attachment', fileName));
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
      'Add Candidates: fills the free places of a batch that has not started (never required) with approved students waiting for a batch, of its district, every document verified (409 beyond its saved size), and sends them to the first officer level that is on',
    returns: 'BatchDetail',
    params: batchParams,
    notFound: NOT_FOUND,
    body: addMembersBody,
  },
  async ({ req, res, params, body }) =>
    ok(res, await shown(res, await addMembers(req, panelOf(res), params.id, body.ids)), 'Candidates added and sent for officer approval'),
);

api.post(
  '/manage/batches/:id/start',
  {
    auth: 'panel', can: 'batches.run', scope: { batch: 'id' },
    limited: true,
    summary:
      "Starts the batch now with its From and To dates (start_date any day, past or future, end_date after it: they become the batch's dates), once every student in it now is final approved, however many of its size that is (409 says why not); the e-mail and password of the signed-in user confirm it (422 when wrong). Never the Super Admin (403)",
    returns: 'BatchDetail',
    params: batchParams,
    notFound: NOT_FOUND,
    body: batchStartBody,
  },
  async ({ req, res, params, body }) => ok(res, await shown(res, await startBatch(req, panelOf(res), params.id, body)), 'Batch started'),
);

api.post(
  '/manage/batches/:id/end',
  {
    auth: 'panel', can: 'batches.run', scope: { batch: 'id' },
    limited: true,
    summary:
      "Ends an ongoing batch, not before its end date (run.ends_from; 409 before it), with the day it ended: end_date, from that end date up to today, becomes the batch's end date; recorded now. The e-mail and password of the signed-in user confirm it (422 when wrong). Never the Super Admin (403)",
    returns: 'BatchDetail',
    params: batchParams,
    notFound: NOT_FOUND,
    body: batchRunBody,
  },
  async ({ req, res, params, body }) => ok(res, await shown(res, await endBatch(req, panelOf(res), params.id, body)), 'Batch ended'),
);
