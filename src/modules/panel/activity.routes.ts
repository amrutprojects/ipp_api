import { z } from 'zod';
import { one, rows } from '../../db/pool';
import { Api } from '../../http/api';
import { panelOf, type PanelUser } from '../../http/auth';
import { ok } from '../../http/respond';
import { contains, listQuery, offset, pageMeta } from '../../lib/paging';
import { isDate, uuid } from '../../lib/text';

/*
 * The activity log (audit_logs) of the panel users, and the Super Admin's overview. A user of some centres sees what the
 * users of those centres did (and their own); a user of every centre sees everything.
 */
export const activityApi = new Api('Panel: activity and overview');
const api = activityApi;

const day = z.string().refine(isDate, 'Use the date format YYYY-MM-DD').optional();
const activityQuery = listQuery(['created_at'] as const)
  .extend({ user_id: uuid('User').optional(), from: day, to: day })
  .strict();
type ActivityQuery = z.infer<typeof activityQuery>;

interface ActivityRow {
  id: string;
  at: Date;
  action: string;
  resource: string;
  resource_id: string | null;
  user_id: string | null;
  user_name: string | null;
  username: string | null;
  details: unknown;
  ip: string | null;
}

const FROM = `FROM audit_logs l LEFT JOIN panel_users u ON u.id = l.actor_id WHERE l.actor_kind = 'PANEL'`;

async function activity(q: Partial<ActivityQuery> & { page: number; limit: number }, user: PanelUser) {
  const params: unknown[] = [];
  let where = '';
  if (user.centres !== null)
    where += ` AND (l.actor_id = $${params.push(user.id)} OR l.actor_id IN (
      SELECT uc.user_id FROM panel_user_centres uc WHERE uc.centre_id = ANY($${params.push([...user.centres])}::uuid[])))`;
  if (q.user_id) where += ` AND l.actor_id = $${params.push(q.user_id)}`;
  if (q.from) where += ` AND l.created_at >= $${params.push(q.from)}::date`;
  if (q.to) where += ` AND l.created_at < $${params.push(q.to)}::date + 1`;
  if (q.search) {
    const n = `$${params.push(contains(q.search))}`;
    where += ` AND (l.action ILIKE ${n} OR l.resource ILIKE ${n} OR u.name ILIKE ${n} OR u.username ILIKE ${n})`;
  }
  const pageParams = [...params];
  const order = q.sortOrder === 'ASC' ? 'ASC' : 'DESC';
  const [count, items] = await Promise.all([
    one<{ total: number }>(`SELECT count(*)::int AS total ${FROM}${where}`, params),
    rows<ActivityRow>(
      `SELECT l.id::text, l.created_at AS at, l.action, l.resource, l.resource_id, l.actor_id AS user_id, u.name AS user_name,
              u.username, l.details, l.ip
       ${FROM}${where} ORDER BY l.created_at ${order}, l.id ${order}
       LIMIT $${pageParams.push(q.limit)} OFFSET $${pageParams.push(offset(q))}`,
      pageParams,
    ),
  ]);
  return { items, meta: pageMeta(q, count!.total) };
}

api.get(
  '/manage/activity',
  {
    auth: 'panel',
    can: 'activity.view',
    summary: "What the panel users did, newest first; filter by user and dates (a user of some centres: their centres' users)",
    returns: '{ id, at, action, resource, resource_id, user_id, user_name, username, details, ip }[]',
    query: activityQuery,
  },
  async ({ res, query }) => {
    const { items, meta } = await activity(query, panelOf(res));
    ok(res, items, undefined, meta);
  },
);

api.get(
  '/manage/overview',
  {
    auth: 'super',
    summary: "The Super Admin's dashboard: centres, users, roles, students per centre and the latest activity",
    returns:
      '{ centres: { total, active, inactive }, users: { total, active, inactive }, roles: { total, active }, users_by_role: { id, name, count }[], students_by_centre: { id, name, code, count }[], recent_activity }',
  },
  async ({ res }) => {
    const [centres, users, roles, byRole, byCentre, recent] = await Promise.all([
      one<{ total: number; active: number; inactive: number }>(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE is_active)::int AS active,
                count(*) FILTER (WHERE NOT is_active)::int AS inactive
         FROM centres WHERE deleted_at IS NULL`,
      ),
      one<{ total: number; active: number; inactive: number }>(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE is_active)::int AS active,
                count(*) FILTER (WHERE NOT is_active)::int AS inactive
         FROM panel_users WHERE deleted_at IS NULL`,
      ),
      one<{ total: number; active: number }>(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE is_active)::int AS active FROM roles WHERE deleted_at IS NULL`,
      ),
      rows<{ id: string; name: string; count: number }>(
        `SELECT r.id, r.name, count(u.id)::int AS count FROM roles r
         LEFT JOIN panel_users u ON u.role_id = r.id AND u.deleted_at IS NULL
         WHERE r.deleted_at IS NULL GROUP BY r.id ORDER BY r.is_super DESC, lower(r.name)`,
      ),
      rows<{ id: string | null; name: string | null; code: string | null; count: number }>(
        `SELECT c.id, c.name, c.code, count(*)::int AS count
         FROM student_accounts a LEFT JOIN centres c ON c.id = a.centre_id
         WHERE a.deleted_at IS NULL AND a.manage_deleted_at IS NULL
         GROUP BY c.id ORDER BY c.id IS NULL, count(*) DESC, lower(c.name)`,
      ),
      activity({ page: 1, limit: 10, sortOrder: 'DESC' }, panelOf(res)),
    ]);
    ok(res, {
      centres,
      users,
      roles,
      users_by_role: byRole,
      students_by_centre: byCentre,
      recent_activity: recent.items,
    });
  },
);
