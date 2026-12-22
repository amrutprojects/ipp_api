import { z } from 'zod';
import { Api } from '../../http/api';
import { ok } from '../../http/respond';
import { blankAsMissing } from '../../lib/paging';
import { isDate } from '../../lib/text';
import { startedBatches } from './invoicing.service';

/*
 * The invoicing system reads here which batches have started and ended (docs/INVOICING_API.md). Read-only: nothing is
 * stored, and no call is audited (the list is read every minute; the request log is enough).
 */
export const invoicingApi = new Api('Integration: invoicing');

const DAY = 'Enter a valid date (YYYY-MM-DD)';
const startedBatchesQuery = z
  .object({
    started_from: z.preprocess(blankAsMissing, z.string({ invalid_type_error: DAY }).trim().refine(isDate, DAY).optional()),
  })
  .strict();

invoicingApi.get(
  '/integrations/invoicing/batches',
  {
    auth: 'invoicing',
    summary:
      'Every started batch, also an ended one, in the order they were started; started_from = only those whose start date is on or after that day',
    returns:
      'StartedBatch { id, code, name, status: SCHEDULED | ONGOING | END_DUE | ENDED, program: { code, name }, course: { id, code, name } | null, centre: { id, code, name }, district: { id, name }, size, students, start_date, end_date, started_at, ended_at, updated_at }[] (never a student or a panel user); meta { total }',
    query: startedBatchesQuery,
  },
  async ({ res, query }) => {
    const list = await startedBatches(query.started_from ?? null);
    ok(res, list, undefined, { total: list.length });
  },
);
