import type { Request } from 'express';
import { one, transaction } from '../../db/pool';
import type { PanelUser } from '../../http/auth';
import { AppError } from '../../http/errors';
import { actionState, clearHistoryState, NOT_NOW } from '../../program/approval';
import { enqueueApplications } from '../../program/link/outbox';
import { kickLink } from '../../program/link/runtime';
import { audit } from '../../services/audit';
import { actor, lockedApplication, studentAccount } from './common';

/*
 * Clear History: an ADMIN clears the approval and rejection history of one form that is back with the Auditor (program/approval:
 * clearHistoryState). Nothing is deleted: every move between stages that is not cleared yet, at every level, and every return to
 * the candidate that was resubmitted, is marked cleared (migration 0015), in one transaction with the record of the clear
 * (history_clears) and the audit log. The stage, the batch, the form, its documents, the batch transfers and the open return (if
 * any) stay as they are. A student of a batch is told to Sarthi (CLEAR_HISTORY), which hides the history there too and shows
 * nobody that it was cleared.
 */
export async function clearHistory(req: Request, user: PanelUser, accountId: string): Promise<{ events: number; returns: number }> {
  const result = await transaction(async (db) => {
    await studentAccount(accountId, db);
    /* Locked: no approval, decision of Sarthi, return or other clear of it comes in between. */
    const p = await lockedApplication(accountId, db);
    if (!p) throw AppError.conflict(NOT_NOW.NOT_SUBMITTED, 'NOT_ALLOWED_NOW');
    const state = (await actionState(db, p.id))!;
    const allowed = clearHistoryState(state);
    if (!allowed.allowed) throw AppError.conflict(allowed.reason!, 'NOT_ALLOWED_NOW');
    const counts = (await one<{ events: number; returns: number }>(
      `SELECT (SELECT count(*)::int FROM approval_events WHERE application_id = $1 AND cleared_at IS NULL) AS events,
              (SELECT count(*)::int FROM application_returns
               WHERE application_id = $1 AND cleared_at IS NULL AND resubmitted_at IS NOT NULL) AS returns`,
      [p.id],
      db,
    ))!;
    const clear = (await one<{ id: string }>(
      `INSERT INTO history_clears (application_id, panel_user_id, actor_name, events, returns) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [p.id, user.id, user.name, counts.events, counts.returns],
      db,
    ))!;
    await db.query(
      `UPDATE approval_events SET cleared_at = now(), history_clear_id = $2 WHERE application_id = $1 AND cleared_at IS NULL`,
      [p.id, clear.id],
    );
    await db.query(
      `UPDATE application_returns SET cleared_at = now(), history_clear_id = $2
       WHERE application_id = $1 AND cleared_at IS NULL AND resubmitted_at IS NOT NULL`,
      [p.id, clear.id],
    );
    /* Nothing for a form in no batch: Sarthi never had it. */
    await enqueueApplications(db, 'CLEAR', [p.id]);
    await audit.inTx(db, req, {
      action: 'edp.application.history_clear',
      resource: 'student_account',
      resourceId: accountId,
      actor: actor(user),
      details: { applicationId: p.id, clear: clear.id, events: counts.events, returns: counts.returns },
    });
    return counts;
  });
  kickLink();
  return result;
}
