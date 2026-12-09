import { Api } from '../../http/api';
import { panelOf } from '../../http/auth';
import { ok } from '../../http/respond';
import { retryBody } from './link.schemas';
import { linkStatus, retry, testLink } from './link.service';

export const linkPanelApi = new Api('Panel: connection to Sarthi');
const api = linkPanelApi;

api.get(
  '/manage/link',
  {
    auth: 'panel', can: 'link.view',
    summary: 'The connection to Sarthi: whether it is on, and the messages that are not sent, oldest first (at most 100)',
    returns:
      '{ enabled, configured, host, pending, failed, last_sent_at, last_received_at, items: { id, kind, batch, student, status, attempts, next_attempt_at, error, created_at }[] } (kind CLEAR / TRANSFER read STUDENT for a VIEWER)',
  },
  async ({ res }) => ok(res, await linkStatus(panelOf(res))),
);

api.post(
  '/manage/link/retry',
  {
    auth: 'panel', can: ['link.manage', 'batches.edit'],
    summary: 'Tries the given messages again now, those of a batch, or all that are not sent',
    returns: '{ retried }',
    body: retryBody,
  },
  async ({ req, res, body }) => {
    const result = await retry(req, panelOf(res), body);
    ok(res, result, result.retried ? `${result.retried} message(s) will be sent again` : 'Nothing is waiting to be sent');
  },
);

api.post(
  '/manage/link/test',
  { auth: 'panel', can: 'link.manage', summary: 'Asks Sarthi whether the connection works', returns: '{ ok, message }' },
  async ({ res }) => ok(res, await testLink()),
);
