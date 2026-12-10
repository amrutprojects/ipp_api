import { replaceDistricts } from '../officer/officer.service';
import type { Request } from 'express';
import { DatabaseError } from 'pg';
import { one, pool, rows, transaction, type Db } from '../../db/pool';
import { loadPanelUser, type PanelUser } from '../../http/auth';
import { AppError } from '../../http/errors';
import { contains } from '../../lib/paging';
import { hashPassword, passwordMatches } from '../../lib/passwords';
import { passwordVersion, signSession } from '../../lib/tokens';
import { audit } from '../../services/audit';
import { actor } from './common';
import type { LoginBody, NewUserBody, UpdateUserBody, UserListQuery } from './users.schemas';

/*
 * The panel's own sign-in and its users. Every user has one role; the Super Admin's role may do everything. Only the Super
 * Admin manages users (the routes check it). There is always at least one active Super Admin: the last one cannot be
 * deactivated, deleted or given another role, and nobody changes their own role, status or centres.
 */

interface UserRow {
  id: string;
  name: string;
  username: string;
  email: string;
  mobile: string | null;
  role_id: string;
  role_name: string;
  is_super: boolean;
  all_centres: boolean;
  centres: { id: string; name: string; code: string | null }[];
  districts: { id: string; name: string }[];
  permissions: { permission: string; allowed: boolean }[];
  is_active: boolean;
  last_login_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const USER_SELECT = `
  SELECT u.id, u.name, u.username, u.email, u.mobile, u.role_id, r.name AS role_name, r.is_super, u.all_centres,
         coalesce((SELECT json_agg(json_build_object('id', c.id, 'name', c.name, 'code', c.code) ORDER BY lower(c.name))
                   FROM panel_user_centres uc JOIN centres c ON c.id = uc.centre_id
                   WHERE uc.user_id = u.id AND c.deleted_at IS NULL), '[]') AS centres,
         coalesce((SELECT json_agg(json_build_object('id', d.id, 'name', d.name) ORDER BY lower(d.name))
                   FROM panel_user_districts ud JOIN districts d ON d.id = ud.district_id
                   WHERE ud.user_id = u.id), '[]') AS districts,
         coalesce((SELECT json_agg(json_build_object('permission', o.permission, 'allowed', o.allowed) ORDER BY o.permission)
                   FROM user_permissions o WHERE o.user_id = u.id), '[]') AS permissions,
         u.is_active, u.last_login_at, u.created_at, u.updated_at
  FROM panel_users u JOIN roles r ON r.id = u.role_id
  WHERE u.deleted_at IS NULL`;

const userDto = (u: UserRow) => ({
  id: u.id,
  name: u.name,
  username: u.username,
  email: u.email,
  mobile: u.mobile,
  role: { id: u.role_id, name: u.role_name, is_super: u.is_super },
  /* The Super Admin has every centre. */
  all_centres: u.is_super || u.all_centres,
  centres: u.centres,
  /* A Divisional Officer's districts (docs/OFFICER_APPROVALS.md). */
  districts: u.districts,
  permissions: u.permissions,
  is_active: u.is_active,
  last_login_at: u.last_login_at,
  created_at: u.created_at,
  updated_at: u.updated_at,
});

const EMAIL_TAKEN = 'A user with this email already exists';
const USERNAME_TAKEN = 'A user with this username already exists';
const LAST_SUPER = 'At least one active Super Admin must remain.';

/* What the signed-in user is and may do: GET /manage/me, and the sign-in's answer. */
export async function profile(user: PanelUser) {
  const centres = user.centres
    ? await rows<{ id: string; name: string; code: string | null }>(
        `SELECT id, name, code FROM centres WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL ORDER BY lower(name)`,
        [user.centres],
      )
    : null;
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    username: user.username,
    role: { id: user.roleId, name: user.roleName, is_super: user.isSuper },
    is_super: user.isSuper,
    permissions: [...user.permissions].sort(),
    /* null = every centre. */
    centres,
    all_centres: centres === null,
  };
}

/* -------------------------------------------------------------------------------------------------------------- sign-in */

const TRIES = 10;
const WINDOW = `interval '15 minutes'`;

/*
 * A try is counted before the password is compared, in one statement: requests sent at the same time cannot get more tries
 * than the limit. False = the account has none left until the window (15 minutes from the first wrong password) is over.
 */
async function countTry(userId: string): Promise<boolean> {
  const row = await one(
    `UPDATE panel_users SET
       failed_logins = CASE WHEN failed_window_start > now() - ${WINDOW} THEN failed_logins + 1 ELSE 1 END,
       failed_window_start = CASE WHEN failed_window_start > now() - ${WINDOW} THEN failed_window_start ELSE now() END
     WHERE id = $1 AND NOT (failed_logins >= $2 AND coalesce(failed_window_start > now() - ${WINDOW}, false))
     RETURNING id`,
    [userId, TRIES],
  );
  return row !== null;
}

/*
 * The final confirmation of a change that is not undone (starting or ending a batch): the signed-in user gives their e-mail
 * and password again. Counted with the sign-in's wrong passwords, so it cannot be used to guess one. A wrong one is a field
 * error (422), not 401: the user stays signed in.
 */
export async function confirmIdentity(user: PanelUser, email: string, password: string): Promise<void> {
  const wrong = () =>
    AppError.validation([
      { field: 'body.password', message: 'The email or password is not right. Enter the ones you are signed in with.' },
    ]);
  const row = await one<{ id: string; password_hash: string; is_active: boolean }>(
    `SELECT id, password_hash, is_active FROM panel_users WHERE id = $1 AND deleted_at IS NULL`,
    [user.id],
  );
  if (!row || !row.is_active) throw wrong();
  if (!(await countTry(row.id))) throw AppError.tooMany('Too many attempts. Please try again later.');
  const matches = await passwordMatches(password, row.password_hash);
  const given = email.trim().toLowerCase();
  if (!matches || (given !== user.email.toLowerCase() && given !== user.username)) throw wrong();
  await pool.query(`UPDATE panel_users SET failed_logins = 0, failed_window_start = NULL WHERE id = $1`, [row.id]);
}

/* With the e-mail or the username. A user whose role is switched off cannot sign in. */
export async function login(body: LoginBody) {
  const user = await one<{ id: string; is_active: boolean; password_hash: string; password_changed_at: Date | null }>(
    `SELECT id, is_active, password_hash, password_changed_at FROM panel_users
     WHERE (email = $1 OR username = $1) AND deleted_at IS NULL ORDER BY (email = $1) DESC LIMIT 1`,
    [body.login],
  );
  if (user && !(await countTry(user.id))) throw AppError.tooMany('Too many attempts. Please try again later.');
  /* Compared for an unknown account too, so the answer takes as long as for a known one. */
  const matches = await passwordMatches(body.password, user?.password_hash);
  const loaded = user && matches && user.is_active ? await loadPanelUser(user.id) : null;
  if (!user || !loaded) throw AppError.unauthorized('Incorrect email/username or password');
  await pool.query(`UPDATE panel_users SET last_login_at = now(), failed_logins = 0, failed_window_start = NULL WHERE id = $1`, [
    user.id,
  ]);
  const { token, expiresAt } = signSession('panel', user.id, passwordVersion(user.password_changed_at));
  return { token, expires_at: expiresAt, admin: await profile(loaded) };
}

/* ---------------------------------------------------------------------------------------------------------------- users */

/* Newest first; search by name, username, e-mail or mobile. */
export async function listUsers(q: UserListQuery = {}) {
  const params: unknown[] = [];
  let where = '';
  if (q.search) {
    const n = `$${params.push(contains(q.search))}`;
    where += ` AND (u.name ILIKE ${n} OR u.username ILIKE ${n} OR u.email ILIKE ${n} OR u.mobile ILIKE ${n})`;
  }
  if (q.role_id) where += ` AND u.role_id = $${params.push(q.role_id)}`;
  if (q.status) where += ` AND u.is_active = ${q.status === 'ACTIVE'}`;
  if (q.centre_id)
    where += ` AND (u.all_centres OR r.is_super OR EXISTS (SELECT 1 FROM panel_user_centres uc WHERE uc.user_id = u.id AND uc.centre_id = $${params.push(q.centre_id)}))`;
  return (await rows<UserRow>(`${USER_SELECT}${where} ORDER BY u.created_at DESC, u.id`, params)).map(userDto);
}

const findUser = async (id: string, db: Db = pool) => {
  const u = await one<UserRow>(`${USER_SELECT} AND u.id = $1`, [id], db);
  if (!u) throw AppError.notFound('User not found');
  return u;
};
export const getUser = async (id: string) => userDto(await findUser(id));

/* The role, locked while the user is saved: it must exist and be on. */
async function checkRole(db: Db, id: string): Promise<{ is_super: boolean }> {
  const role = await one<{ is_super: boolean; is_active: boolean }>(
    `SELECT is_super, is_active FROM roles WHERE id = $1 AND deleted_at IS NULL FOR SHARE`,
    [id],
    db,
  );
  if (!role) throw AppError.validation([{ field: 'body.role_id', message: 'Role not found' }]);
  if (!role.is_active) throw AppError.validation([{ field: 'body.role_id', message: 'This role is inactive. Choose an active role.' }]);
  return role;
}

/* The centres, which must all exist; a user who is not of every centre needs at least one (the Super Admin has them all). */
async function checkCentres(db: Db, ids: string[], all: boolean, isSuper: boolean): Promise<void> {
  if (isSuper || all) return;
  if (!ids.length) throw AppError.validation([{ field: 'body.centre_ids', message: 'Select at least one centre, or all centres' }]);
  const found = await rows<{ id: string }>(`SELECT id FROM centres WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`, [ids], db);
  if (found.length !== ids.length) throw AppError.validation([{ field: 'body.centre_ids', message: 'Centre not found' }]);
}

async function saveCentres(db: Db, userId: string, ids: string[]) {
  await db.query(`DELETE FROM panel_user_centres WHERE user_id = $1 AND NOT (centre_id = ANY($2::uuid[]))`, [userId, ids]);
  await db.query(
    `INSERT INTO panel_user_centres (user_id, centre_id) SELECT $1, x FROM unnest($2::uuid[]) AS x ON CONFLICT DO NOTHING`,
    [userId, ids],
  );
}

async function savePermissions(db: Db, userId: string, list: { permission: string; allowed: boolean }[]) {
  await db.query(`DELETE FROM user_permissions WHERE user_id = $1`, [userId]);
  if (!list.length) return;
  await db.query(
    `INSERT INTO user_permissions (user_id, permission, allowed) SELECT $1, p, a FROM unnest($2::text[], $3::boolean[]) AS t (p, a)`,
    [userId, list.map((o) => o.permission), list.map((o) => o.allowed)],
  );
}

function taken(err: unknown): never {
  if (err instanceof DatabaseError && err.constraint === 'uq_panel_users_email') throw AppError.conflict(EMAIL_TAKEN);
  if (err instanceof DatabaseError && err.constraint === 'uq_panel_users_username') throw AppError.conflict(USERNAME_TAKEN);
  throw err;
}

export async function addUser(req: Request, by: PanelUser, body: NewUserBody) {
  const hash = await hashPassword(body.password);
  try {
    const id = await transaction(async (db) => {
      const role = await checkRole(db, body.role_id);
      const centres = body.centre_ids ?? [];
      await checkCentres(db, centres, body.all_centres, role.is_super);
      const user = (await one<{ id: string }>(
        `INSERT INTO panel_users (name, username, email, mobile, password_hash, role_id, all_centres)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [body.name, body.username, body.email, body.mobile ?? null, hash, body.role_id, body.all_centres],
        db,
      ))!;
      if (!body.all_centres && !role.is_super) await saveCentres(db, user.id, centres);
      await savePermissions(db, user.id, body.permissions ?? []);
      if (body.district_ids?.length) await replaceDistricts(db, user.id, body.district_ids, []);
      await audit.inTx(db, req, {
        action: 'edp.user.create',
        resource: 'panel_user',
        resourceId: user.id,
        actor: actor(by),
        details: { roleId: body.role_id, allCentres: body.all_centres, centres: centres.length },
      });
      return user.id;
    });
    return getUser(id);
  } catch (err) {
    taken(err);
  }
}

/*
 * The active Super Admins and the user, locked until the transaction ends: of two Super Admins who change each other at the
 * same time, an active one always remains. The one who asks must still be an active Super Admin.
 */
async function lockedUser(db: Db, by: PanelUser, id: string) {
  const supers = await rows<{ id: string }>(
    `SELECT u.id FROM panel_users u JOIN roles r ON r.id = u.role_id
     WHERE r.is_super AND u.is_active AND u.deleted_at IS NULL ORDER BY u.id FOR UPDATE OF u`,
    [],
    db,
  );
  const locked = await one(`SELECT 1 FROM panel_users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id], db);
  if (!locked) throw AppError.notFound('User not found');
  if (!supers.some((a) => a.id === by.id)) throw AppError.unauthorized('Please log in to continue.');
  const user = await findUser(id, db);
  return { user, lastSuper: user.is_super && user.is_active && supers.every((a) => a.id === user.id) };
}

/* Any of the fields. Not one's own role or centres (so nobody locks themself out), nor the last active Super Admin's role. */
export async function updateUser(req: Request, by: PanelUser, id: string, body: UpdateUserBody) {
  try {
    await transaction(async (db) => {
      const { user, lastSuper } = await lockedUser(db, by, id);
      const roleId = body.role_id ?? user.role_id;
      const self = user.id === by.id;
      if (roleId !== user.role_id && self) throw AppError.conflict('You cannot change your own role');
      if (self && (body.all_centres !== undefined || body.centre_ids || body.permissions))
        throw AppError.conflict('You cannot change your own centres or permissions');
      const role = roleId === user.role_id ? { is_super: user.is_super } : await checkRole(db, roleId);
      if (lastSuper && !role.is_super) throw AppError.conflict(LAST_SUPER);
      const all = body.all_centres ?? user.all_centres;
      const centres = body.centre_ids ?? user.centres.map((c) => c.id);
      await checkCentres(db, centres, all, role.is_super);
      await db.query(
        `UPDATE panel_users SET name = $2, username = $3, email = $4, mobile = $5, role_id = $6, all_centres = $7, updated_at = now()
         WHERE id = $1`,
        [
          id,
          body.name ?? user.name,
          body.username ?? user.username,
          body.email ?? user.email,
          body.mobile === undefined ? user.mobile : body.mobile,
          roleId,
          all,
        ],
      );
      if (body.centre_ids || body.all_centres !== undefined) await saveCentres(db, id, all || role.is_super ? [] : centres);
      if (body.permissions) await savePermissions(db, id, body.permissions);
      if (body.district_ids) await replaceDistricts(db, id, body.district_ids);
      await audit.inTx(db, req, {
        action: 'edp.user.update',
        resource: 'panel_user',
        resourceId: id,
        actor: actor(by),
        details: { fields: Object.keys(body), roleId },
      });
    });
    return getUser(id);
  } catch (err) {
    taken(err);
  }
}

/* A new password set by the Super Admin: the user is signed out everywhere (the session carries the password's version). */
export async function resetPassword(req: Request, by: PanelUser, id: string, password: string) {
  const hash = await hashPassword(password);
  await transaction(async (db) => {
    await lockedUser(db, by, id);
    await db.query(
      `UPDATE panel_users SET password_hash = $2, password_changed_at = now(), failed_logins = 0, failed_window_start = NULL,
         updated_at = now() WHERE id = $1`,
      [id, hash],
    );
    await audit.inTx(db, req, { action: 'edp.user.password', resource: 'panel_user', resourceId: id, actor: actor(by) });
  });
}

/* Deletes a user: signed out at once, cannot sign in; its records keep its name. Not oneself, nor the last active Super Admin. */
export async function deleteUser(req: Request, by: PanelUser, id: string) {
  return transaction(async (db) => {
    const { user, lastSuper } = await lockedUser(db, by, id);
    if (user.id === by.id) throw AppError.conflict('You cannot delete your own account');
    if (lastSuper) throw AppError.conflict(LAST_SUPER);
    await db.query(`UPDATE panel_users SET deleted_at = now(), is_active = false, updated_at = now() WHERE id = $1`, [id]);
    await audit.inTx(db, req, {
      action: 'edp.user.delete',
      resource: 'panel_user',
      resourceId: id,
      actor: actor(by),
      details: { roleId: user.role_id },
    });
  });
}

/* Switches a user on or off. Not oneself, nor the last active Super Admin. */
export async function setUserStatus(req: Request, by: PanelUser, id: string, isActive: boolean) {
  await transaction(async (db) => {
    const { user, lastSuper } = await lockedUser(db, by, id);
    if (!isActive && user.id === by.id) throw AppError.conflict('You cannot deactivate your own account');
    if (!isActive && lastSuper) throw AppError.conflict(LAST_SUPER);
    if (user.is_active === isActive) return;
    await db.query(`UPDATE panel_users SET is_active = $2, updated_at = now() WHERE id = $1`, [id, isActive]);
    await audit.inTx(db, req, {
      action: 'edp.user.status',
      resource: 'panel_user',
      resourceId: id,
      actor: actor(by),
      details: { isActive },
    });
  });
  return getUser(id);
}
