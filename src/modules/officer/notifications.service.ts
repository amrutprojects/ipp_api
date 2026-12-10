import { z } from 'zod';
import { pool, rows } from '../../db/pool';
import type { PanelUser } from '../../http/auth';
import { listQuery, offset, pageMeta } from '../../lib/paging';
import { uuid } from '../../lib/text';
import { centreSql } from '../../program/scope';

/*
 * The bell of the panel: a centre's users (batches.view) are told when forms of their batches get the final approval
 * (program/chain.ts notifyFinalApproved), by an officer in IPP or in Sarthi. Read or not per user.
 */
export const notificationsQuery = listQuery(['updatedAt'] as const);
export const readBody = z
  .object({ ids: z.array(uuid('Notification').transform((v) => v.toLowerCase())).max(500).optional() })
  .strict();

const FINAL_BY: Record<string, string> = { 'Head Officer': 'Head Office', 'Super Admin': 'Super Admin' };

/* FROM and WHERE of the user's notifications (their centres; `r` = their read mark). */
function scope(user: PanelUser, params: unknown[]): string {
  params.push(user.id);
  return `FROM panel_notifications n
    LEFT JOIN batches b ON b.id = n.batch_id
    LEFT JOIN panel_notification_reads r ON r.notification_id = n.id AND r.user_id = $${params.length}::uuid
    WHERE (b.id IS NULL OR b.deleted_at IS NULL)${centreSql(user.centres, 'n.centre_id', params)}`;
}

const unreadOf = async (user: PanelUser): Promise<{ total: number; unread: number }> => {
  const params: unknown[] = [];
  const [counts] = await rows<{ total: number; unread: number }>(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE r.user_id IS NULL)::int AS unread ${scope(user, params)}`,
    params,
  );
  return counts;
};

export async function notifications(user: PanelUser, q: z.infer<typeof notificationsQuery>) {
  const counts = await unreadOf(user);
  const params: unknown[] = [];
  const found = await rows<{
    id: string;
    kind: 'FINAL_APPROVED';
    count: number;
    by_role: string | null;
    batch_id: string | null;
    batch_code: string | null;
    batch_name: string | null;
    updated_at: Date;
    read: boolean;
  }>(
    `SELECT n.id, n.kind, n.count, n.by_role, b.id AS batch_id, b.code AS batch_code, b.name AS batch_name, n.updated_at,
            r.user_id IS NOT NULL AS read
       ${scope(user, params)} ORDER BY n.updated_at DESC, n.id DESC LIMIT ${q.limit} OFFSET ${offset(q)}`,
    params,
  );
  const items = found.map((n) => {
    const by = FINAL_BY[n.by_role ?? ''] ?? n.by_role ?? 'the officers';
    const forms = `${n.count} form${n.count === 1 ? '' : 's'}`;
    return {
      id: n.id,
      kind: n.kind,
      title: `Final approval received${n.batch_code ? ` — ${n.batch_code}` : ''}`,
      body: `${forms} of batch ${n.batch_name ?? ''} ${n.count === 1 ? 'was' : 'were'} finally approved by ${by}.`.replace(/\s+/g, ' '),
      batch: n.batch_id ? { id: n.batch_id, code: n.batch_code, name: n.batch_name } : null,
      createdAt: n.updated_at.toISOString(),
      read: n.read,
    };
  });
  return { items, meta: { ...pageMeta(q, counts.total), unread: counts.unread } };
}

/* Marks the given notifications (or all of the user's) read; answers how many are unread now. */
export async function markRead(user: PanelUser, ids: string[] | null): Promise<{ unread: number }> {
  const params: unknown[] = [];
  const from = scope(user, params);
  const only = ids ? ` AND n.id = ANY($${params.push(ids)}::uuid[])` : '';
  const me = `$${params.push(user.id)}::uuid`;
  await pool.query(
    `INSERT INTO panel_notification_reads (notification_id, user_id)
     SELECT n.id, ${me} ${from}${only} AND r.user_id IS NULL ON CONFLICT DO NOTHING`,
    params,
  );
  return { unread: (await unreadOf(user)).unread };
}
