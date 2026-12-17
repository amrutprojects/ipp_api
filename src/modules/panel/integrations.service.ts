import type { Request } from 'express';
import { DatabaseError } from 'pg';
import { one, pool, rows, transaction, type Db } from '../../db/pool';
import type { PanelUser } from '../../http/auth';
import { AppError } from '../../http/errors';
import { contains } from '../../lib/paging';
import { decryptSecret, encryptSecret } from '../../lib/secrets';
import { audit } from '../../services/audit';
import { LOGIN_LINK_SOURCE, requestLoginLink, type LinkFailure } from '../../services/login-link';
import { actor } from './common';
import type { IntegrationListQuery, NewIntegrationBody, UpdateIntegrationBody } from './integrations.schemas';

/*
 * External Integration (docs/EXTERNAL_INTEGRATION.md). The Super Admin keeps, against a panel user (any role: students are
 * not panel users), the external applications that user opens from the panel's top bar: the name on the button, the
 * application's address, the user's e-mail and password there (encrypted, lib/secrets.ts; never sent back), and whether it is
 * on. The user then opens one with a click: IPP's API asks the application for a one-time sign-in link (LMS Lite's Staff
 * Sign-in Link API, services/login-link.ts) and the browser goes to it. Every change and every click is in the audit log, never
 * with the password, the link or the user's e-mail there.
 */

interface IntegrationRow {
  id: string;
  panel_user_id: string;
  user_name: string;
  username: string;
  user_email: string;
  role_name: string;
  user_active: boolean;
  user_deleted: boolean;
  application_name: string;
  application_url: string;
  external_username: string;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
  created_by: string | null;
  updated_by: string | null;
}

const SELECT = `
  SELECT i.id, i.panel_user_id, u.name AS user_name, u.username, u.email AS user_email, r.name AS role_name,
         u.is_active AS user_active, (u.deleted_at IS NOT NULL) AS user_deleted,
         i.application_name, i.application_url, i.external_username, i.is_active, i.created_at, i.updated_at,
         cb.name AS created_by, ub.name AS updated_by
  FROM external_integrations i
  JOIN panel_users u ON u.id = i.panel_user_id
  JOIN roles r ON r.id = u.role_id
  LEFT JOIN panel_users cb ON cb.id = i.created_by
  LEFT JOIN panel_users ub ON ub.id = i.updated_by
  WHERE true`;

/* What the panel gets: never the password, only that one is saved (it always is). */
const integrationDto = (r: IntegrationRow) => ({
  id: r.id,
  user: {
    id: r.panel_user_id,
    name: r.user_name,
    username: r.username,
    email: r.user_email,
    role: r.role_name,
    is_active: r.user_active,
    /* A user deleted since: the application is never offered to anyone; the Super Admin may delete it. */
    deleted: r.user_deleted,
  },
  application_name: r.application_name,
  application_url: r.application_url,
  external_username: r.external_username,
  has_password: true,
  is_active: r.is_active,
  created_at: r.created_at,
  updated_at: r.updated_at,
  created_by: r.created_by,
  updated_by: r.updated_by,
});

export const INTEGRATION_NOT_FOUND = 'Integration not found';
export const INTEGRATION_EXISTS = 'This user already has an application with this name. Edit that one instead.';
const USER_NOT_FOUND = 'User not found. Choose a panel user who has not been deleted.';

const hostOf = (address: string) => new URL(address).hostname;

/* ------------------------------------------------------------------------------------------------------ Super Admin */

/* By user (A to Z), then application; search by the user's name, username or e-mail, or the application's name. */
export async function listIntegrations(q: IntegrationListQuery = {}) {
  const params: unknown[] = [];
  let where = '';
  if (q.search) {
    const n = `$${params.push(contains(q.search))}`;
    where += ` AND (u.name ILIKE ${n} OR u.username ILIKE ${n} OR u.email ILIKE ${n} OR i.application_name ILIKE ${n})`;
  }
  if (q.user_id) where += ` AND i.panel_user_id = $${params.push(q.user_id)}`;
  if (q.status) where += ` AND i.is_active = ${q.status === 'ACTIVE'}`;
  return (
    await rows<IntegrationRow>(`${SELECT}${where} ORDER BY lower(u.name), u.id, lower(i.application_name), i.id`, params)
  ).map(integrationDto);
}

async function findIntegration(id: string, db: Db = pool) {
  const r = await one<IntegrationRow>(`${SELECT} AND i.id = $1`, [id], db);
  if (!r) throw AppError.notFound(INTEGRATION_NOT_FOUND);
  return r;
}
export const getIntegration = async (id: string) => integrationDto(await findIntegration(id));

/* The panel user, who must exist and not be deleted (an inactive one may be given one, for when they are switched on). */
async function checkUser(db: Db, id: string): Promise<void> {
  const found = await one(`SELECT 1 FROM panel_users WHERE id = $1 AND deleted_at IS NULL FOR SHARE`, [id], db);
  if (!found) throw AppError.validation([{ field: 'body.panel_user_id', message: USER_NOT_FOUND }]);
}

function taken(err: unknown): never {
  if (err instanceof DatabaseError && err.constraint === 'uq_external_integrations_user_app')
    throw AppError.conflict(INTEGRATION_EXISTS, 'INTEGRATION_EXISTS');
  throw err;
}

export async function addIntegration(req: Request, by: PanelUser, body: NewIntegrationBody) {
  try {
    const id = await transaction(async (db) => {
      await checkUser(db, body.panel_user_id);
      const isActive = body.is_active ?? true;
      const made = (await one<{ id: string }>(
        `INSERT INTO external_integrations
           (panel_user_id, application_name, application_url, external_username, password_encrypted, is_active, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7) RETURNING id`,
        [
          body.panel_user_id,
          body.application_name,
          body.application_url,
          body.external_username,
          encryptSecret(body.password),
          isActive,
          by.id,
        ],
        db,
      ))!;
      await audit.inTx(db, req, {
        action: 'edp.integration.create',
        resource: 'external_integration',
        resourceId: made.id,
        actor: actor(by),
        details: {
          user_id: body.panel_user_id,
          application: body.application_name,
          host: hostOf(body.application_url),
          is_active: isActive,
        },
      });
      return made.id;
    });
    return getIntegration(id);
  } catch (err) {
    taken(err);
  }
}

async function lockedIntegration(db: Db, id: string) {
  const locked = await one(`SELECT 1 FROM external_integrations WHERE id = $1 FOR UPDATE`, [id], db);
  if (!locked) throw AppError.notFound(INTEGRATION_NOT_FOUND);
  return findIntegration(id, db);
}

/* Any of the details; a password left out keeps the saved one. The audit names the fields changed, never their values. */
export async function updateIntegration(req: Request, by: PanelUser, id: string, body: UpdateIntegrationBody) {
  try {
    await transaction(async (db) => {
      const now = await lockedIntegration(db, id);
      if (body.panel_user_id && body.panel_user_id !== now.panel_user_id) await checkUser(db, body.panel_user_id);
      const url = body.application_url ?? now.application_url;
      /* The fields that really change (the panel sends them all); a password given always counts. */
      const changed = (Object.keys(body) as (keyof UpdateIntegrationBody)[])
        .filter((k) => k === 'password' || body[k] !== now[k])
        .sort();
      await db.query(
        `UPDATE external_integrations SET panel_user_id = $2, application_name = $3, application_url = $4, external_username = $5,
           password_encrypted = coalesce($6, password_encrypted), is_active = $7, updated_by = $8
         WHERE id = $1`,
        [
          id,
          body.panel_user_id ?? now.panel_user_id,
          body.application_name ?? now.application_name,
          url,
          body.external_username ?? now.external_username,
          body.password === undefined ? null : encryptSecret(body.password),
          body.is_active ?? now.is_active,
          by.id,
        ],
      );
      await audit.inTx(db, req, {
        action: 'edp.integration.update',
        resource: 'external_integration',
        resourceId: id,
        actor: actor(by),
        details: {
          user_id: body.panel_user_id ?? now.panel_user_id,
          application: body.application_name ?? now.application_name,
          host: hostOf(url),
          fields: changed,
        },
      });
    });
    return getIntegration(id);
  } catch (err) {
    taken(err);
  }
}

export async function setIntegrationStatus(req: Request, by: PanelUser, id: string, isActive: boolean) {
  await transaction(async (db) => {
    const now = await lockedIntegration(db, id);
    await db.query(`UPDATE external_integrations SET is_active = $2, updated_by = $3 WHERE id = $1`, [id, isActive, by.id]);
    await audit.inTx(db, req, {
      action: 'edp.integration.status',
      resource: 'external_integration',
      resourceId: id,
      actor: actor(by),
      details: { user_id: now.panel_user_id, application: now.application_name, is_active: isActive },
    });
  });
  return getIntegration(id);
}

/* The row goes, and the saved password with it; the audit log keeps that it was there. */
export async function deleteIntegration(req: Request, by: PanelUser, id: string) {
  await transaction(async (db) => {
    const gone = await one<{ panel_user_id: string; application_name: string }>(
      `DELETE FROM external_integrations WHERE id = $1 RETURNING panel_user_id, application_name`,
      [id],
      db,
    );
    if (!gone) throw AppError.notFound(INTEGRATION_NOT_FOUND);
    await audit.inTx(db, req, {
      action: 'edp.integration.delete',
      resource: 'external_integration',
      resourceId: id,
      actor: actor(by),
      details: { user_id: gone.panel_user_id, application: gone.application_name },
    });
  });
}

/* ------------------------------------------------------------------------------------------------------ the staff member */

/* The signed-in user's own applications that are on: the buttons of their top bar. */
export const myApps = (user: PanelUser) =>
  rows<{ id: string; name: string }>(
    `SELECT id, application_name AS name FROM external_integrations
     WHERE panel_user_id = $1 AND is_active ORDER BY lower(application_name), id`,
    [user.id],
  );

/*
 * IPP's own limit on the clicks, per user, on top of LMS Lite's own limits (its settings): at most OPEN_PER_MINUTE in a minute
 * and OPEN_PER_HOUR in an hour. Kept in this process's memory, like the API's other rate limits.
 */
export const OPEN_PER_MINUTE = 10;
export const OPEN_PER_HOUR = 60;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const clicks = new Map<string, number[]>();

export function takeClick(userId: string, now = Date.now()): boolean {
  const recent = (clicks.get(userId) ?? []).filter((t) => t > now - HOUR);
  const lastMinute = recent.filter((t) => t > now - MINUTE).length;
  if (recent.length >= OPEN_PER_HOUR || lastMinute >= OPEN_PER_MINUTE) {
    clicks.set(userId, recent);
    return false;
  }
  recent.push(now);
  clicks.set(userId, recent);
  return true;
}
/* For the tests: every user starts with no clicks. */
export const forgetClicks = () => clicks.clear();

export const APP_NOT_AVAILABLE = 'This application is not available to you. Ask the Super Admin.';
export const TOO_MANY_CLICKS = 'Too many sign-in attempts. Please try again in a minute.';

type Refusal = LinkFailure | 'PASSWORD_UNREADABLE';
const REFUSALS: Readonly<Record<Refusal, { status: number; code: string; message: (app: string) => string }>> = {
  MISSING_DETAILS: {
    status: 409,
    code: 'APP_DETAILS_INCOMPLETE',
    message: (app) => `Your ${app} sign-in details are incomplete. Ask the Super Admin to check them.`,
  },
  PASSWORD_UNREADABLE: {
    status: 409,
    code: 'APP_DETAILS_INCOMPLETE',
    message: (app) => `Your ${app} password saved here cannot be read. Ask the Super Admin to save it again.`,
  },
  INVALID_CREDENTIALS: {
    status: 409,
    code: 'APP_LOGIN_FAILED',
    message: (app) => `The ${app} email or password saved for you is not right. Ask the Super Admin to update it.`,
  },
  ACCOUNT_INACTIVE: {
    status: 409,
    code: 'APP_ACCOUNT_INACTIVE',
    message: (app) => `Your ${app} account is inactive. Contact the ${app} administrator.`,
  },
  RATE_LIMITED: { status: 429, code: 'APP_RATE_LIMITED', message: () => TOO_MANY_CLICKS },
  UNREACHABLE: {
    status: 502,
    code: 'APP_UNREACHABLE',
    message: (app) => `${app} is not reachable right now. Please try again later.`,
  },
  BAD_RESPONSE: {
    status: 502,
    code: 'APP_UNREACHABLE',
    message: (app) => `${app} did not send a sign-in link. Please try again later.`,
  },
};

/*
 * Opens one of the user's own applications that is on: asks it for a one-time sign-in link with the saved credentials and
 * gives the link to the browser, which goes there at once. Never answers 401 (that would sign the user out of IPP): a wrong
 * saved password is 409 APP_LOGIN_FAILED. Every click is audited, as `login` or `failed` with the reason, with the
 * application's name, the source (IPP), the request's origin, address and browser (audit_logs.ip / user_agent).
 */
export async function openApp(req: Request, user: PanelUser, id: string) {
  const row = await one<{
    id: string;
    application_name: string;
    application_url: string;
    external_username: string;
    password_encrypted: Buffer;
  }>(
    `SELECT id, application_name, application_url, external_username, password_encrypted FROM external_integrations
     WHERE id = $1 AND panel_user_id = $2 AND is_active`,
    [id, user.id],
  );
  if (!row) throw AppError.notFound(APP_NOT_AVAILABLE);
  const origin = req.header('origin')?.slice(0, 200);
  const base = {
    application: row.application_name,
    source: LOGIN_LINK_SOURCE,
    host: hostOf(row.application_url),
    ...(origin ? { origin } : {}),
  };
  const failed = async (reason: Refusal | 'TOO_MANY_CLICKS', appStatus: number | null = null) =>
    audit.record(req, {
      action: 'edp.integration.link_failed',
      resource: 'external_integration',
      resourceId: row.id,
      actor: actor(user),
      details: { ...base, status: 'failed', reason, ...(appStatus ? { app_status: appStatus } : {}) },
    });
  const refuse = (reason: Refusal) => {
    const r = REFUSALS[reason];
    return new AppError(r.status, r.message(row.application_name), r.code);
  };

  if (!takeClick(user.id)) {
    await failed('TOO_MANY_CLICKS');
    throw AppError.tooMany(TOO_MANY_CLICKS, 'APP_RATE_LIMITED');
  }
  let password: string;
  try {
    password = decryptSecret(row.password_encrypted);
  } catch {
    await failed('PASSWORD_UNREADABLE');
    throw refuse('PASSWORD_UNREADABLE');
  }
  const outcome = await requestLoginLink(row.application_url, row.external_username, password);
  if (!outcome.ok) {
    await failed(outcome.reason, outcome.status);
    throw refuse(outcome.reason);
  }
  await audit.record(req, {
    action: 'edp.integration.link',
    resource: 'external_integration',
    resourceId: row.id,
    actor: actor(user),
    details: { ...base, status: 'login' },
  });
  return { url: outcome.url, expires_at: outcome.expiresAt, expires_in_seconds: outcome.expiresInSeconds };
}
