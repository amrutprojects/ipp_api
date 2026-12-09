import type { Request } from 'express';
import { DatabaseError } from 'pg';
import { one, pool, rows, transaction, type Db } from '../../db/pool';
import type { PanelUser } from '../../http/auth';
import { AppError } from '../../http/errors';
import { PERMISSION_MODULES, PERMISSIONS } from '../../program/permissions';
import { audit } from '../../services/audit';
import { actor } from './common';
import type { NewRoleBody, UpdateRoleBody } from './roles.schemas';

/*
 * The roles the Super Admin makes, each a set of permissions of the catalogue. The Super Admin's own role is shown but never
 * changed or deleted; a role that users have cannot be deleted (move them first), and switching one off takes its
 * permissions away from its users at once.
 */

interface RoleRow {
  id: string;
  name: string;
  description: string | null;
  is_super: boolean;
  is_active: boolean;
  permissions: string[];
  users: number;
  active_users: number;
  created_at: Date;
  updated_at: Date;
}

const ROLE_SELECT = `
  SELECT r.id, r.name, r.description, r.is_super, r.is_active,
         coalesce((SELECT array_agg(p.permission ORDER BY p.permission) FROM role_permissions p WHERE p.role_id = r.id), '{}')
           AS permissions,
         (SELECT count(*)::int FROM panel_users u WHERE u.role_id = r.id AND u.deleted_at IS NULL) AS users,
         (SELECT count(*)::int FROM panel_users u WHERE u.role_id = r.id AND u.deleted_at IS NULL AND u.is_active) AS active_users,
         r.created_at, r.updated_at
  FROM roles r WHERE r.deleted_at IS NULL`;

/* The Super Admin's role has every permission. */
const roleDto = (r: RoleRow) => ({ ...r, permissions: r.is_super ? [...PERMISSIONS] : r.permissions });

const NAME_TAKEN = 'A role with this name already exists';
const SUPER_FIXED = "The Super Admin's role cannot be changed or deleted.";

/* The catalogue, by module: what a role can be given. */
export const permissionCatalogue = () =>
  PERMISSION_MODULES.map((m) => ({
    key: m.key,
    label: m.label,
    centre_wise: m.centreWise,
    actions: m.actions.map((a) => ({ key: `${m.key}.${a.key}`, action: a.key, label: a.label })),
  }));

/* The Super Admin's role first, then A to Z. */
export const listRoles = async () =>
  (await rows<RoleRow>(`${ROLE_SELECT} ORDER BY r.is_super DESC, lower(r.name), r.id`)).map(roleDto);

async function findRole(id: string, db: Db = pool) {
  const r = await one<RoleRow>(`${ROLE_SELECT} AND r.id = $1`, [id], db);
  if (!r) throw AppError.notFound('Role not found');
  return r;
}
export const getRole = async (id: string) => roleDto(await findRole(id));

async function savePermissions(db: Db, roleId: string, list: string[]) {
  await db.query(`DELETE FROM role_permissions WHERE role_id = $1`, [roleId]);
  if (list.length)
    await db.query(`INSERT INTO role_permissions (role_id, permission) SELECT $1, x FROM unnest($2::text[]) AS x`, [roleId, list]);
}

function taken(err: unknown): never {
  if (err instanceof DatabaseError && err.constraint === 'uq_roles_name') throw AppError.conflict(NAME_TAKEN);
  throw err;
}

export async function addRole(req: Request, by: PanelUser, body: NewRoleBody) {
  try {
    const id = await transaction(async (db) => {
      const role = (await one<{ id: string }>(
        `INSERT INTO roles (name, description, is_active, created_by, updated_by) VALUES ($1, $2, $3, $4, $4) RETURNING id`,
        [body.name, body.description ?? null, body.is_active ?? true, by.id],
        db,
      ))!;
      await savePermissions(db, role.id, body.permissions);
      await audit.inTx(db, req, {
        action: 'edp.role.create',
        resource: 'role',
        resourceId: role.id,
        actor: actor(by),
        details: { permissions: body.permissions },
      });
      return role.id;
    });
    return getRole(id);
  } catch (err) {
    taken(err);
  }
}

async function lockedRole(db: Db, id: string) {
  const locked = await one(`SELECT 1 FROM roles WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id], db);
  if (!locked) throw AppError.notFound('Role not found');
  const role = await findRole(id, db);
  if (role.is_super) throw AppError.conflict(SUPER_FIXED);
  return role;
}

export async function updateRole(req: Request, by: PanelUser, id: string, body: UpdateRoleBody) {
  try {
    await transaction(async (db) => {
      const role = await lockedRole(db, id);
      await db.query(`UPDATE roles SET name = $2, description = $3, is_active = $4, updated_by = $5 WHERE id = $1`, [
        id,
        body.name ?? role.name,
        body.description === undefined ? role.description : body.description,
        body.is_active ?? role.is_active,
        by.id,
      ]);
      if (body.permissions) await savePermissions(db, id, body.permissions);
      await audit.inTx(db, req, {
        action: 'edp.role.update',
        resource: 'role',
        resourceId: id,
        actor: actor(by),
        details: { fields: Object.keys(body), ...(body.permissions ? { permissions: body.permissions } : {}) },
      });
    });
    return getRole(id);
  } catch (err) {
    taken(err);
  }
}

export async function deleteRole(req: Request, by: PanelUser, id: string) {
  await transaction(async (db) => {
    const role = await lockedRole(db, id);
    if (role.users)
      throw AppError.conflict(
        `This role has ${role.users} user${role.users === 1 ? '' : 's'}. Give them another role before deleting it.`,
        'ROLE_IN_USE',
      );
    await db.query(`UPDATE roles SET deleted_at = now(), is_active = false, updated_by = $2 WHERE id = $1`, [id, by.id]);
    await audit.inTx(db, req, { action: 'edp.role.delete', resource: 'role', resourceId: id, actor: actor(by) });
  });
}
