import { one, pool, rows, transaction, type Db } from '../../db/pool';
import { AppError } from '../../http/errors';
import { centreSql, type Centres } from '../../program/scope';
import { orConflict, record, type By } from './common.service';
import { insertTechnology, lockTechnologies } from './options.service';
import type { CentreTechnologiesBody, NewCentreTechnologyBody } from './technologies.schemas';

/*
 * Technologies are centre-wise: a centre offers the active technologies ticked for it (centre_technologies.is_active), and a
 * student of the centre chooses from these only; a centre with none ticked offers none. Unticking keeps the technology the
 * centre's (unticked), so it stays in the centre's list. `codes` = the ticked ones that are not deleted, also those switched
 * off in the master (not offered while off); `own_codes` = every one the centre has, ticked or not.
 */
interface CentreTechnologies {
  centre_id: string;
  centre: string;
  centre_code: string;
  district: string;
  codes: string[];
  own_codes: string[];
}

function centres(db: Db, scope: Centres, centreId: string | null) {
  const params: unknown[] = [centreId];
  return rows<CentreTechnologies>(
    `SELECT c.id AS centre_id, c.name AS centre, c.code AS centre_code, d.name AS district,
            coalesce(array_agg(o.code::text ORDER BY o.display_order, o.code) FILTER (WHERE o.id IS NOT NULL AND t.is_active), '{}') AS codes,
            coalesce(array_agg(o.code::text ORDER BY o.display_order, o.code) FILTER (WHERE o.id IS NOT NULL), '{}') AS own_codes
     FROM centres c
     JOIN districts d ON d.id = c.district_id
     LEFT JOIN centre_technologies t ON t.centre_id = c.id
     LEFT JOIN program_options o ON o.id = t.option_id AND o.kind = 'TECHNOLOGY' AND o.deleted_at IS NULL
     WHERE c.deleted_at IS NULL AND ($1::uuid IS NULL OR c.id = $1::uuid)${centreSql(scope, 'c.id', params)}
     GROUP BY c.id, d.name ORDER BY lower(c.name), c.id`,
    params,
    db,
  );
}

/*
 * The technologies a user may give a centre: every one (not deleted) for a user of every centre; otherwise those one of their
 * centres has, so an auditor never takes a technology of another centre (a new one they add themselves). null = every one.
 */
async function choices(db: Db, scope: Centres): Promise<string[] | null> {
  if (scope === null) return null;
  const params: unknown[] = [];
  const found = await rows<{ code: string }>(
    `SELECT DISTINCT o.code, o.display_order FROM centre_technologies t
     JOIN program_options o ON o.id = t.option_id AND o.kind = 'TECHNOLOGY' AND o.deleted_at IS NULL
     WHERE true${centreSql(scope, 't.centre_id', params)} ORDER BY o.display_order, o.code`,
    params,
    db,
  );
  return found.map((r) => r.code);
}

const lockCentre = async (db: Db, centreId: string) => {
  if (!(await one('SELECT 1 FROM centres WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [centreId], db)))
    throw AppError.notFound('Centre not found');
};

/* A centre never has two technologies of the same name (any capitals); two centres may (each its own technology). */
const sameNameText = (centre: string, name: string) => `${centre} already has a technology named "${name}".`;

export const technologiesService = {
  /* The user's centres, A to Z, and the technologies they may give them (null = every one). */
  async list(scope: Centres) {
    return { items: await centres(pool, scope, null), choices: await choices(pool, scope) };
  },

  /*
   * Sets which technologies a centre offers (also an inactive centre): the given ones ticked, the centre's others unticked (kept,
   * not removed); none = it offers none. A user of some centres only gives technologies their centres have. The route checked
   * the centre is the user's.
   */
  save(who: By, scope: Centres, centreId: string, body: CentreTechnologiesBody) {
    return transaction(async (db) => {
      await lockCentre(db, centreId);
      const options = await rows<{ id: string; code: string }>(
        `SELECT id, code FROM program_options WHERE kind = 'TECHNOLOGY' AND deleted_at IS NULL AND upper(code) = ANY($1::text[])`,
        [body.codes],
        db,
      );
      if (options.length !== body.codes.length)
        throw AppError.validation([{ field: 'body.codes', message: 'Choose technologies of the Technology master only' }]);
      const allowed = await choices(db, scope);
      if (allowed && options.some((o) => !allowed.includes(o.code)))
        throw AppError.validation([
          { field: 'body.codes', message: 'Choose technologies your centres offer, or add a new one with Add technology' },
        ]);
      const twice = await one<{ name_en: string }>(
        `SELECT min(name_en) AS name_en FROM program_options WHERE upper(code) = ANY($1::text[]) AND kind = 'TECHNOLOGY'
         GROUP BY lower(name_en) HAVING count(*) > 1 LIMIT 1`,
        [body.codes],
        db,
      );
      if (twice)
        throw AppError.validation([
          { field: 'body.codes', message: `A centre cannot have two technologies named "${twice.name_en}": choose one of them` },
        ]);
      const ids = options.map((o) => o.id);
      await db.query('UPDATE centre_technologies SET is_active = (option_id = ANY($2::uuid[])) WHERE centre_id = $1', [centreId, ids]);
      await db.query(
        `INSERT INTO centre_technologies (centre_id, option_id, is_active) SELECT $1, x, true FROM unnest($2::uuid[]) AS x
         ON CONFLICT (centre_id, option_id) DO UPDATE SET is_active = true`,
        [centreId, ids],
      );
      await record(db, who, 'edp.master.centre_technologies', 'centre', centreId, { count: options.length });
      return (await centres(db, null, centreId))[0]!;
    });
  },

  /*
   * Adds a technology to a centre: always a new one of the Technology master (the next code, T13, …) that is the centre's own,
   * also when another centre has one of that name. Refused when this centre already has one of that name (any capitals, also
   * one switched off). The route checked the centre is the user's (the Super Admin: any centre, chosen first).
   */
  add(who: By, centreId: string, body: NewCentreTechnologyBody) {
    return orConflict({ uq_program_options_code: sameNameText('This centre', body.name_en) }, () =>
      transaction(async (db) => {
        await lockCentre(db, centreId);
        await lockTechnologies(db);
        const same = await one<{ name_en: string; centre: string }>(
          `SELECT o.name_en, c.name AS centre FROM centre_technologies t
           JOIN program_options o ON o.id = t.option_id AND o.kind = 'TECHNOLOGY' AND o.deleted_at IS NULL
           JOIN centres c ON c.id = t.centre_id
           WHERE t.centre_id = $2 AND lower(o.name_en) = lower($1) LIMIT 1`,
          [body.name_en, centreId],
          db,
        );
        if (same) throw AppError.conflict(sameNameText(same.centre, same.name_en));
        const option = await insertTechnology(db, { name_en: body.name_en, name_mr: body.name_mr, is_active: true });
        await db.query('INSERT INTO centre_technologies (centre_id, option_id) VALUES ($1, $2)', [centreId, option.id]);
        await record(db, who, 'edp.master.centre_technology_add', 'centre', centreId, { code: option.code, new: true });
        return { centre: (await centres(db, null, centreId))[0]!, code: option.code, new: true };
      }),
    );
  },
};
