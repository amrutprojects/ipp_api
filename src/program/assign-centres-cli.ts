import { pending } from '../db/migrate';
import { one, pool, rows, transaction, type Db } from '../db/pool';
import { audit } from '../services/audit';
import { enqueueApplications } from './link/outbox';

/*
 * Gives every student without a centre the given one (docs/RBAC_CENTRES_PLAN.md): their account (student_accounts.centre_id)
 * and, when their form names no Center Name, the form too. Students that already have a centre keep it. One transaction,
 * and run again it changes nothing. Students in a batch get an UPDATE message for Sarthi, so it learns the centre.
 *   npm run centres:assign -- --centre SMG-01            what would change (the same as --dry-run)
 *   npm run centres:assign -- --centre SMG-01 --yes      changes it
 */

interface Summary {
  centre: { id: string; code: string; name: string };
  students: number;
  alreadyThere: number;
  keptOther: { code: string | null; name: string | null; count: number }[];
  assigned: number;
  formsUpdated: number;
  sarthiUpdates: number;
}

async function assign(db: Db, code: string, apply: boolean): Promise<Summary> {
  const centre = await one<{ id: string; code: string; name: string }>(
    `SELECT id, code, name FROM centres WHERE upper(code) = upper($1) AND deleted_at IS NULL`,
    [code],
    db,
  );
  if (!centre) throw new Error(`No centre with the code ${code}`);
  const counts = await rows<{ centre_id: string | null; code: string | null; name: string | null; count: number }>(
    `SELECT a.centre_id, c.code, c.name, count(*)::int AS count
     FROM student_accounts a LEFT JOIN centres c ON c.id = a.centre_id
     WHERE a.deleted_at IS NULL GROUP BY a.centre_id, c.code, c.name ORDER BY count(*) DESC`,
    [],
    db,
  );
  const students = counts.reduce((n, r) => n + r.count, 0);
  const alreadyThere = counts.find((r) => r.centre_id === centre.id)?.count ?? 0;
  const keptOther = counts.filter((r) => r.centre_id && r.centre_id !== centre.id).map(({ code, name, count }) => ({ code, name, count }));
  const without = counts.find((r) => r.centre_id === null)?.count ?? 0;

  /* The forms that name no centre, of the students without one, locked in one order. */
  const forms = await rows<{ id: string; in_batch: boolean }>(
    `SELECT p.id, p.batch_id IS NOT NULL AS in_batch FROM applications p JOIN student_accounts a ON a.id = p.account_id
     WHERE a.deleted_at IS NULL AND a.centre_id IS NULL AND p.deleted_at IS NULL AND p.centre_id IS NULL
     ORDER BY p.id ${apply ? 'FOR UPDATE OF p' : ''}`,
    [],
    db,
  );
  const summary: Summary = {
    centre,
    students,
    alreadyThere,
    keptOther,
    assigned: without,
    formsUpdated: forms.length,
    sarthiUpdates: forms.filter((f) => f.in_batch).length,
  };
  if (!apply || !without) return summary;

  await db.query(
    `UPDATE applications SET data = jsonb_set(coalesce(data, '{}'::jsonb), '{centre_id}', to_jsonb($2::text))
     WHERE id = ANY($1::uuid[])`,
    [forms.map((f) => f.id), centre.id],
  );
  /* Also the students whose form had none to change (no form yet, or one deleted). */
  await db.query(`UPDATE student_accounts SET centre_id = $1 WHERE centre_id IS NULL AND deleted_at IS NULL`, [centre.id]);
  await enqueueApplications(
    db,
    'UPDATE',
    forms.filter((f) => f.in_batch).map((f) => f.id),
  );
  await audit.inTx(db, null, {
    action: 'edp.centres.assign',
    resource: 'centre',
    resourceId: centre.id,
    actor: { kind: 'SYSTEM', id: null },
    details: { students: without, forms: forms.length },
  });
  return summary;
}

async function main(args: string[]): Promise<void> {
  if ((await pending()).length) throw new Error('Pending migrations: run "npm run db:migrate" first');
  const at = args.indexOf('--centre');
  const code = at >= 0 ? args[at + 1] : undefined;
  if (!code) throw new Error('Usage: npm run centres:assign -- --centre <CODE> [--dry-run | --yes]');
  const apply = args.includes('--yes') && !args.includes('--dry-run');
  const s = await transaction((db) => assign(db, code, apply));
  const lines = [
    `Centre: ${s.centre.code} — ${s.centre.name}`,
    `Students: ${s.students}`,
    `  already of ${s.centre.code}: ${s.alreadyThere}`,
    ...s.keptOther.map((k) => `  kept at ${k.code ?? '?'} (${k.name ?? 'unknown'}): ${k.count}`),
    `  without a centre: ${s.assigned}${apply ? ' → assigned' : ' (would be assigned)'}`,
    `Forms given the Center Name: ${s.formsUpdated}`,
    `Sarthi UPDATE messages (students in a batch): ${s.sarthiUpdates}`,
  ];
  console.log(lines.join('\n'));
  if (!apply) console.log('\nNothing changed. Run again with --yes to assign.');
}

main(process.argv.slice(2))
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
