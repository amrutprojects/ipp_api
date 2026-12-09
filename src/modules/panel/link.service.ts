import type { Request } from 'express';
import { config } from '../../config';
import { pool, transaction } from '../../db/pool';
import { can, NOT_ALLOWED, type PanelUser } from '../../http/auth';
import { batchInScope } from '../../program/scope';
import { AppError } from '../../http/errors';
import { callSarthi, linkReady, PING_PATH } from '../../program/link/client';
import { messageCounts, retryMessages, unsentMessages } from '../../program/link/outbox';
import { kickLink } from '../../program/link/runtime';
import { audit } from '../../services/audit';
import { actor } from './common';
import type { RetryBody } from './link.schemas';

/* The link to Sarthi, as the Auditor sees it: whether it is on, and what is not sent and why. */
/*
 * A student's message that tells of a Clear History or a Change Batch is an ADMIN's to know (they alone see the clears and
 * the transfer history): a VIEWER reads it as a change of the student's record (STUDENT).
 */
const ADMIN_ONLY_KINDS = new Set(['CLEAR', 'TRANSFER']);

export async function linkStatus(user: PanelUser) {
  const { enabled, url, secret } = config.link;
  const [counts, items] = await Promise.all([messageCounts(pool), unsentMessages(pool)]);
  return {
    enabled,
    configured: !!url && !!secret,
    host: url ? new URL(url).host : null,
    ...counts,
    items:
      can(user, 'batch_changes.manage') ? items : items.map((m) => (ADMIN_ONLY_KINDS.has(m.kind) ? { ...m, kind: 'STUDENT' as const } : m)),
  };
}

export async function retry(req: Request, user: PanelUser, body: RetryBody) {
  /* Without link.manage: the messages of one batch of the user's centres (the batch's page), never all of them. */
  if (!can(user, 'link.manage') && !(body.batch_id && (await batchInScope(user.centres, body.batch_id))))
    throw AppError.forbidden(NOT_ALLOWED);
  const retried = await transaction(async (db) => {
    const n = await retryMessages(db, { ids: body.ids, batchId: body.batch_id });
    await audit.inTx(db, req, {
      action: 'edp.link.retry',
      resource: 'link',
      resourceId: body.batch_id ?? null,
      actor: actor(user),
      details: { messages: n },
    });
    return n;
  });
  kickLink();
  return { retried };
}

/* Whether Sarthi answers, and knows the secret. */
export async function testLink() {
  if (!linkReady())
    return { ok: false, message: config.link.enabled ? 'The connection is not set up.' : 'The connection is switched off.' };
  const answer = await callSarthi(fetch, 'GET', PING_PATH, '', new Date());
  return answer.kind === 'done' ? { ok: true, message: 'Sarthi answered.' } : { ok: false, message: answer.error };
}
