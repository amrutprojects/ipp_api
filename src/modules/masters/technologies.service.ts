import { one, pool, rows, transaction, type Db } from '../../db/pool';
import { AppError } from '../../http/errors';
import { centreSql, type Centres } from '../../program/scope';
import { record, type By } from './common.service';
import type { CentreTechnologiesBody } from './technologies.schemas';

/*
 * The technologies offered to the students of a centre. None selected, or none of the selected ones active any more: every
 * active technology (`all`). `codes` also has the selected ones that are switched off.
 */
interface CentreTechnologies {
  centre_id: string;
  centre: string;
  centre_code: string;
  district: string;
  all: boolean;
  codes: string[];
}

function centres(db: Db, scope: Centres, centreId: string | null) {
  const params: unknown[] = [centreId];
  return rows<CentreTechnologies>(
    `SELECT c.id AS centre_id, c.name AS centre, c.code AS centre_code, d.name AS district,
            NOT coalesce(bool_or(o.is_active), false) AS all,
            coalesce(array_agg(o.code::text ORDER BY o.display_order, o.code) FILTER (WHERE o.id IS NOT NULL), '{}') AS codes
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

export const technologiesService = {
  /* The user's centres, A to Z. */
  list: (scope: Centres) => centres(pool, scope, null),

  /* Replaces the technologies a centre offers (also an inactive centre); none = all. The route checked it is the user's. */
  save(who: By, centreId: string, body: CentreTechnologiesBody) {
    return transaction(async (db) => {
      const centre = await one('SELECT 1 FROM centres WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [centreId], db);
      if (!centre) throw AppError.notFound('Centre not found');
      const options = await rows<{ id: string }>(
        `SELECT id FROM program_options WHERE kind = 'TECHNOLOGY' AND deleted_at IS NULL AND upper(code) = ANY($1::text[])`,
        [body.codes],
        db,
      );
      if (options.length !== body.codes.length)
        throw AppError.validation([{ field: 'body.codes', message: 'Choose technologies of the Technology master only' }]);
      await db.query('DELETE FROM centre_technologies WHERE centre_id = $1', [centreId]);
      await db.query('INSERT INTO centre_technologies (centre_id, option_id) SELECT $1, x FROM unnest($2::uuid[]) AS x', [
        centreId,
        options.map((o) => o.id),
      ]);
      await record(db, who, 'edp.master.centre_technologies', 'centre', centreId, { count: options.length });
      return (await centres(db, null, centreId))[0]!;
    });
  },
};
