import { Api } from '../../http/api';
import { panelOf } from '../../http/auth';
import { ok } from '../../http/respond';
import { finalShownAs } from '../../program/final-view';
import { dissolveApprovedBody } from './approved-dissolve.schemas';
import { assertDissolveApprovedOn, dissolveApprovedBatch } from './approved-dissolve.service';
import { batchParams } from './batches.schemas';

/* Dissolve approved batch (approved-dissolve.service). Not "Dissolve batch" of rejected students: that is batch-removals. */
export const approvedDissolveApi = new Api('Panel: dissolve approved batch');

const PATH = '/manage/batches/:id/dissolve-approved';

/* Before everything else, also the sign-in: while env.DISSOLVE_APPROVED_BATCH is off this is 404 to whoever calls it. */
approvedDissolveApi.router.post(PATH, (_req, _res, next) => {
  assertDissolveApprovedOn();
  next();
});

approvedDissolveApi.post(
  PATH,
  {
    auth: 'panel', can: 'batches.remove', scope: { batch: 'id' },
    limited: true,
    summary:
      'Dissolve approved batch: permanently deletes a batch whose every student is final approved and that has not started, with its audit log entries and the whole officer history of its students (every approval, rejection and reason, from earlier batches too); its students wait for a batch again (409 otherwise). It cannot be undone and is recorded nowhere. The e-mail and password of the signed-in user confirm it (422 when wrong). Never the Super Admin (403). 404 while DISSOLVE_APPROVED_BATCH is off',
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
