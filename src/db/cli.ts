import { env } from '../config/env';
import { password as passwordRule } from '../lib/text';
import { migrate, pending } from './migrate';
import { pool } from './pool';
import { seed } from './seeds';
import { FRESH_USERS, freshStart, whatIsThere } from './seeds/fresh';

/*
 * Database commands: `migrate` (run what is pending), `status`, `seed` (fill the masters; safe to run again), and `fresh`
 * (empty the database and fill it with the Super Admin's setup, seeds/fresh.ts). `fresh` only shows what it would do unless
 * given --yes and the database's name; a database with students also needs --delete-students, and production --production.
 *   npm run db:fresh
 *   SEED_PASSWORD='…' npm run db:fresh -- --yes --database <DB_NAME> [--delete-students] [--production]
 */
async function fresh(args: string[]): Promise<void> {
  if ((await pending()).length) throw new Error('Pending migrations: run "npm run db:migrate" first');
  const there = await whatIsThere();
  const students = there.student_accounts ?? 0;
  const at = args.indexOf('--database');
  const named = at >= 0 ? args[at + 1] : undefined;
  console.log(`Database: ${env.DB_NAME}`);
  console.log(
    Object.keys(there).length
      ? `It will be emptied: ${Object.entries(there)
          .map(([t, n]) => `${t} ${n}`)
          .join(', ')}`
      : 'It is empty.',
  );
  console.log(`Logins it makes: ${FRESH_USERS.map((u) => `${u.username} (${u.role})`).join(', ')}`);
  if (!args.includes('--yes')) {
    console.log(
      `Nothing changed. To do it: SEED_PASSWORD='…' npm run db:fresh -- --yes --database ${env.DB_NAME}${students ? ' --delete-students' : ''}`,
    );
    return;
  }
  if (named !== env.DB_NAME) throw new Error(`Give the database's name to empty it: --database ${env.DB_NAME}`);
  if (students && !args.includes('--delete-students'))
    throw new Error(`The database has ${students} student account(s) and their forms: add --delete-students to delete them too`);
  if (env.isProduction && !args.includes('--production'))
    throw new Error('NODE_ENV is production: add --production to empty this database');
  const checked = passwordRule.safeParse(process.env.SEED_PASSWORD ?? '');
  if (!checked.success) throw new Error(`SEED_PASSWORD: ${checked.error.issues[0]!.message}`);
  const added = await freshStart(checked.data);
  console.log('Fresh start done. Added:', added);
}

/* Database commands (see above). */
async function main(command: string | undefined): Promise<void> {
  if (command === 'migrate') {
    const ran = await migrate();
    console.log(ran.length ? `Migrations run: ${ran.join(', ')}` : 'The database is up to date.');
  } else if (command === 'status') {
    const missing = await pending();
    console.log(missing.length ? `Pending: ${missing.join(', ')}` : 'The database is up to date.');
  } else if (command === 'seed') {
    if ((await pending()).length) throw new Error('Pending migrations: run "npm run db:migrate" first');
    console.log('Seeded:', await seed());
  } else if (command === 'fresh') await fresh(process.argv.slice(3));
  else throw new Error('Use: migrate | status | seed | fresh');
}

main(process.argv[2])
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
