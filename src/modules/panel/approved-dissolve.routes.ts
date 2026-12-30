import { Api } from '../../http/api';
import { panelOf } from '../../http/auth';
import { ok } from '../../http/respond';
import { finalShownAs } from '../../program/final-view';
import { dissolveApprovedBody } from './approved-dissolve.schemas';
import { dissolveApprovedBatch } from './approved-dissolve.service';
import { batchParams } from './batches.schemas';

/* Dissolve approved batch (approved-dissolve.service). Not "Dissolve batch" of rejected students: that is batch-removals. */
export const approvedDissolveApi = new Api('Panel: dissolve approved batch');

approvedDissolveApi.post(
  '/manage/batches/:id/dissolve-approved',
  {
    auth: 'panel', can: 'batches.remove', scope: { batch: 'id' },
    limited: true,
    summary:
      'Dissolve approved batch: permanently deletes a batch whose every student is final approved and that has not started, with its approval history and audit log entries; its students wait for a batch again (409 otherwise). It cannot be undone and is recorded nowhere. The e-mail and password of the signed-in user confirm it (422 when wrong). Never the Super Admin (403)',
    returns: '{ id, code, name, students }',
    params: batchParams,
    notFound: 'Batch not found',
    body: dissolveApprovedBody,
  },
  async ({ res, params, body }) => {
    const user = panelOf(res);
    ok(res, await dissolveApprovedBatch(user, params.id, body, await finalShownAs(user)), 'Batch dissolved');
  },
);
