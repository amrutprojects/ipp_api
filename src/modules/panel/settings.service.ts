import type { Request } from 'express';
import { one, rows, transaction } from '../../db/pool';
import type { PanelUser } from '../../http/auth';
import { AppError } from '../../http/errors';
import { loadProgram } from '../../program/masters';
import { batchSettings, saveSetting, type SettingKey, type SettingValues } from '../../program/settings';
import { centreSql, type Centres } from '../../program/scope';
import { audit } from '../../services/audit';
import { actor } from './common';

export const CENTRE_NOT_FOUND = 'Centre not found';

/* The centre's id, when it exists and is not deleted (the route already checked it is one of the user's). */
export async function centreOf(id: string): Promise<string> {
  const c = await one<{ id: string }>(`SELECT id FROM centres WHERE id = $1 AND deleted_at IS NULL`, [id]);
  if (!c) throw AppError.notFound(CENTRE_NOT_FOUND);
  return c.id;
}

/* Saves one of a centre's settings, and who did (not what: it holds contact details). */
export const saveSettings = <K extends SettingKey>(
  req: Request,
  user: PanelUser,
  centreId: string,
  key: K,
  value: SettingValues[K],
) =>
  transaction(async (db) => {
    await saveSetting(db, centreId, key, value, user.id);
    await audit.inTx(db, req, {
      action: `edp.settings.${key}`,
      resource: 'settings',
      resourceId: centreId,
      actor: actor(user),
      details: { key },
    });
  });

/* What a new batch of the centre must be: its size, and whether each of its students must have a district (Masters → Form fields). */
export async function batchRules(centreId: string) {
  const [size, program] = await Promise.all([batchSettings(centreId), loadProgram()]);
  return { ...size, district_required: program.requires('district_id') };
}

/* The size of a new batch at each of the user's centres that is not deleted (for picking students of a batch). */
export async function batchSizes(scope: Centres) {
  const params: unknown[] = [];
  const list = await rows<{ id: string; name: string }>(
    `SELECT id, name FROM centres WHERE deleted_at IS NULL${centreSql(scope, 'id', params)} ORDER BY lower(name)`,
    params,
  );
  const [program, sizes] = await Promise.all([loadProgram(), Promise.all(list.map((c) => batchSettings(c.id)))]);
  return {
    centres: list.map((c, i) => ({ centre_id: c.id, name: c.name, size: sizes[i]!.size })),
    district_required: program.requires('district_id'),
  };
}
