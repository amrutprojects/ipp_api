import { createHash, timingSafeEqual } from 'node:crypto';
import type { RequestHandler, Response } from 'express';
import { env } from '../config/env';
import { one, pool, type Db } from '../db/pool';
import { passwordVersion, readSession } from '../lib/tokens';
import { effectivePermissions, type Permission } from '../program/permissions';
import { assertStudentLogin } from '../program/registration';
import { AppError } from './errors';

/* The signed-in student (a verified portal account). */
export interface StudentAccount {
  id: string;
  first_name: string;
  middle_name: string | null;
  last_name: string;
  email: string;
  mobile: string;
  /* The centre the student chose at sign-up (or later in the form): program/scope.ts. */
  centre_id: string | null;
  verified_at: Date | null;
  password_changed_at: Date | null;
}

/*
 * The signed-in panel user, read again on every request so that a change of role, permissions or centres works at once.
 * The Super Admin may do everything; any other user what their role and their own grants and denials give
 * (program/permissions.ts), and only for the students and batches of their centres (centres: null = every centre).
 */
export interface PanelUser {
  id: string;
  name: string;
  email: string;
  username: string;
  roleId: string;
  roleName: string;
  isSuper: boolean;
  permissions: ReadonlySet<Permission>;
  centres: string[] | null;
}

export const PASSWORD_CHANGED = 'Your password was changed. Please log in again.';
export const NOT_ALLOWED = 'You do not have permission to do this. Ask the Super Admin for access.';
export const SUPER_ONLY = 'Only the Super Admin can do this.';
const LOG_IN = 'Please log in to continue.';

const bearer = (header: string | undefined) => {
  const [scheme, value] = (header ?? '').split(' ');
  return scheme?.toLowerCase() === 'bearer' && value ? value : null;
};

const guard =
  (check: (token: string, res: Response) => Promise<void>): RequestHandler =>
  (req, res, next) => {
    const token = bearer(req.header('authorization'));
    if (!token) return next(AppError.unauthorized(LOG_IN));
    check(token, res).then(() => next(), next);
  };

/*
 * A signed-in student: active and verified. A session from before the password was last changed is refused, so a password
 * reset also signs out every other device. While self-registration is closed no student is logged in (401 LOGIN_CLOSED).
 */
export const requireStudent = guard(async (token, res) => {
  const { id, pv } = readSession('student', token);
  await assertStudentLogin(401);
  const account = await one<StudentAccount>(
    `SELECT id, first_name, middle_name, last_name, email, mobile, centre_id, verified_at, password_changed_at
     FROM student_accounts WHERE id = $1 AND is_active AND deleted_at IS NULL`,
    [id],
  );
  if (!account?.verified_at) throw AppError.unauthorized(LOG_IN);
  if (pv !== passwordVersion(account.password_changed_at)) throw AppError.unauthorized(PASSWORD_CHANGED);
  res.locals.student = account;
});

interface PanelRow {
  id: string;
  name: string;
  email: string;
  username: string;
  password_changed_at: Date | null;
  all_centres: boolean;
  role_id: string;
  role_name: string;
  is_super: boolean;
  role_active: boolean;
  role_permissions: string[];
  own: { permission: string; allowed: boolean }[];
  centres: string[];
}

/* An active panel user with their role, permissions and centres (null = not one, or switched off). */
export async function loadPanelUser(id: string, db: Db = pool): Promise<(PanelUser & { password_changed_at: Date | null }) | null> {
  const u = await one<PanelRow>(
    `SELECT u.id, u.name, u.email, u.username, u.password_changed_at, u.all_centres,
            r.id AS role_id, r.name AS role_name, r.is_super, (r.is_active AND r.deleted_at IS NULL) AS role_active,
            coalesce((SELECT array_agg(p.permission) FROM role_permissions p WHERE p.role_id = r.id), '{}') AS role_permissions,
            coalesce((SELECT json_agg(json_build_object('permission', o.permission, 'allowed', o.allowed))
                      FROM user_permissions o WHERE o.user_id = u.id), '[]') AS own,
            coalesce((SELECT array_agg(c.centre_id) FROM panel_user_centres c
                      JOIN centres x ON x.id = c.centre_id AND x.deleted_at IS NULL WHERE c.user_id = u.id), '{}') AS centres
     FROM panel_users u JOIN roles r ON r.id = u.role_id
     WHERE u.id = $1 AND u.is_active AND u.deleted_at IS NULL`,
    [id],
    db,
  );
  if (!u) return null;
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    username: u.username,
    roleId: u.role_id,
    roleName: u.role_name,
    isSuper: u.is_super,
    permissions: effectivePermissions({ isSuper: u.is_super, isActive: u.role_active, permissions: u.role_permissions }, u.own),
    centres: u.is_super || u.all_centres ? null : u.centres,
    password_changed_at: u.password_changed_at,
  };
}

/* A signed-in panel user. */
export const requirePanel = guard(async (token, res) => {
  const { id, pv } = readSession('panel', token);
  const user = await loadPanelUser(id);
  if (!user) throw AppError.unauthorized(LOG_IN);
  if (pv !== passwordVersion(user.password_changed_at)) throw AppError.unauthorized(PASSWORD_CHANGED);
  const { password_changed_at: _changed, ...panel } = user;
  res.locals.panel = panel satisfies PanelUser;
});

/* A user with at least one of the permissions; else 403. After requirePanel. */
export const requirePermission =
  (...any: Permission[]): RequestHandler =>
  (_req, res, next) => {
    const user = res.locals.panel as PanelUser | undefined;
    if (!user) return next(AppError.unauthorized(LOG_IN));
    next(any.some((p) => user.permissions.has(p)) ? undefined : AppError.forbidden(NOT_ALLOWED));
  };

/* The Super Admin; anyone else gets 403. After requirePanel. */
export const requireSuper: RequestHandler = (_req, res, next) => {
  const user = res.locals.panel as PanelUser | undefined;
  if (!user) return next(AppError.unauthorized(LOG_IN));
  next(user.isSuper ? undefined : AppError.forbidden(SUPER_ONLY));
};

export const NO_INVOICING_KEY = 'The invoicing link is not set up.';
const digest = (v: string) => createHash('sha256').update(v).digest();

/*
 * The invoicing system, with its own key (INVOICING_API_KEY) as the bearer token: it reads the started batches, nothing else.
 * Compared in constant time; a missing and a wrong key get the same answer. No key in the settings = 503.
 */
export const requireInvoicingKey: RequestHandler = (req, _res, next) => {
  const expected = env.INVOICING_API_KEY;
  if (!expected) return next(AppError.unavailable(NO_INVOICING_KEY));
  const key = bearer(req.header('authorization'));
  next(key && timingSafeEqual(digest(key), digest(expected)) ? undefined : AppError.unauthorized());
};

export const can = (user: PanelUser, permission: Permission): boolean => user.permissions.has(permission);

export const studentOf = (res: Response) => res.locals.student as StudentAccount;
export const panelOf = (res: Response) => res.locals.panel as PanelUser;
