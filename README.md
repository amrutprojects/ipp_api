# ipp_backend

Backend of the **3 Month Internship Placement Program** portal: the student form (sign-up, OTP, three steps, documents, submission) and the
Auditor panel `/manage` (students, document verification, approval, batches, masters, users, settings).

Node.js 20+, TypeScript, Express, PostgreSQL 14+. Plan and analysis: [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md),
[docs/analysis](docs/analysis).

## Run locally

1. `npm ci`
2. `cp .env.example .env` and fill it in (database, `SESSION_SECRET`, the two Aadhaar keys; `PANEL_ADMIN_EMAIL` and `PANEL_ADMIN_PASSWORD`
   for the first Auditor account). For the tests: `.env.test` with a database whose name contains `test` and `STORAGE_DIR=storage/test`.
3. `npm run db:create` makes the role and the databases of `.env` / `.env.test` (superuser password in `PGPASSWORD`), once.
4. `npm run db:migrate` and `npm run db:seed` (tables; then states, districts, dropdowns, documents, form fields).
5. `npm run dev` starts the API on port 5101. Documentation: <http://localhost:5101/api/docs>.

### Fresh start: a working system in one command

`npm run db:fresh` **empties the database** (every student, form, batch, user, log) and fills it with what the Super Admin
sets up, ready to use (`src/db/seeds/fresh.ts`, data in `fresh-data.json`):

- **Masters:** states, districts, every list (castes, education, technologies …), documents, form fields, centres SMG-01 and
  SMG-02, and the technologies of SMG-01.
- **Settings:** batch size 30, approval chain DO → COEP → Head Office, self-registration closed, help, welcome and support texts.
- **Roles and permissions:** Super Admin, Centre Auditor, Divisional Officer, COEP, Head Officer.
- **CMS:** the website's texts, courses and FAQs. Logos and the favicon are uploaded again in CMS.
- **Users:** `superadmin`, `centre.smg01` (SMG-01), `divisional.officer` (Dhule, Jalgaon, Nashik, Pune), `coep` (Ahilyanagar,
  Nashik) and `head.officer`, all with the password in `SEED_PASSWORD`. Change their names, emails and passwords under Users.

Registration numbers start again at IPP-000001 and batch codes at IPP-B-0001. Uploaded files in storage are not deleted.

```
npm run db:migrate
npm run db:fresh                                    # shows what it would delete; changes nothing
SEED_PASSWORD='…' npm run db:fresh -- --yes --database <DB_NAME> --delete-students
```

It refuses without `--yes` and the database's own name; while the database has students it also needs `--delete-students`,
and with `NODE_ENV=production` also `--production`. It runs in one transaction: if anything fails, nothing changes.
**Never run it on the live database** unless the live data is meant to go; take a dump first (`pg_dump`).

The portal uses it with `VITE_API_PROXY_TARGET=http://localhost:5101` in the portal's `.env`.

`STATIC_OTP=666666` in `.env` fixes the OTP on a developer's own machine: no SMS is sent. It works only with `NODE_ENV=development` and
`PORTAL_URL` on localhost; every other environment ignores it.

## Commands

|                                                            |                                                                    |
| ---------------------------------------------------------- | ------------------------------------------------------------------ |
| `npm run dev` / `npm run build` / `npm start`              | develop / compile to `dist` / run the compiled server              |
| `npm run typecheck` · `npm run lint` · `npm test`          | checks; the tests run on the database of `.env.test`               |
| `npm run db:status` · `db:migrate` · `db:seed`             | database (`db:migrate:prod`, `db:seed:prod` run the compiled ones) |
| `npm run db:fresh` (`db:fresh:prod`)                       | empty the database and fill the Super Admin's setup (above)        |
| `PANEL_PASSWORD=… npm run panel:admin -- <email> "<name>"` | make a Super Admin, or give that user a new password and the Super Admin role (in the `.env` database) |
| `npm run import:legacy -- --dry-run` / `-- --yes`          | copy the earlier system's data into an empty database (below)      |

## Layout

```
src/config      environment                     src/program   the program's rules (masters, form, approval, checks, link)
src/http        endpoints, guards, errors       src/modules   student · panel · masters · link · health
src/lib         tokens, passwords, Aadhaar, …   src/import    copy of the earlier system's data
src/db          pool, migrations, seeds         src/services  storage, SMS, e-mail, audit
```

Every endpoint is declared once with `Api` (`src/http/api.ts`): who may call it, what it accepts, its handler. The routes and the
documentation come from the same declaration. A change of the database is a new file in `src/db/migrations` (a file that has been run must
not be edited).

## Roles

|                           |                                                                 |
| ------------------------- | --------------------------------------------------------------- |
| Student                   | own form and documents only; a submitted form cannot be changed |
| Panel ADMIN (the Auditor) | everything in the panel                                         |
| Panel VIEWER              | views and downloads; every change is refused (403)              |

Approval: every document verified → approved by the Auditor → in a batch (of one district and one centre, at most its centre's batch
size: Settings) → with the Divisional Officer → COEP → Head Office → approved. The Super Admin can switch officer levels off; a level that
is off is skipped, and the last level that is on gives the final approval. The officers decide in IPP (Approvals,
[docs/OFFICER_APPROVALS.md](docs/OFFICER_APPROVALS.md)); a rejection goes back one level at a time.

## Sarthi

The link to Sarthi (an outbox of messages and Sarthi's signed calls) is removed: the officers decide in IPP. Its old tables
(`link_outbox`, `link_inbound`) and their rows are kept as they were; nothing writes or reads them any more. Old
`SARTHI_LINK_*` / `SARTHI_API_URL` settings in an `.env` are ignored.

## Security notes

- Checks an ADMIN writes for a field (regular expressions, JavaScript functions) run in a sandbox (`src/program/sandbox.ts`): no access to
  this server, 4 MB of memory, 50 ms.
- `npm audit` names zod 3 (memory while validating oversized collections). Requests are limited to 100 kB of JSON before they are validated,
  so it cannot be used here; zod 4 changes every message definition and is a step of its own.
- `npm ci` may skip install scripts (npm 11): bcrypt brings its prebuilt binaries, nothing needs to be built.

## Deploy

1. PostgreSQL role and database; `.env` with `NODE_ENV=production`, `PORTAL_URL` and `CORS_ORIGINS` of the portal's domain, real secrets,
   SMS and SMTP settings, storage. `TRUST_PROXY` = the number of reverse proxies in front. The landing page's Register and Login buttons
   lead to `PORTAL_REGISTER_URL` and `PORTAL_LOGIN_URL` (empty = `PORTAL_URL` + `/register`, `/login`), unless Manage → CMS → Site &
   links sets its own addresses; `{register_url}` and `{login_url}` in an FAQ answer become the same pages.
2. `npm ci && npm run build && npm run db:migrate:prod && npm run db:seed:prod`
3. Run `node dist/server.js` under a process manager (PM2, systemd). It starts only when no migration is pending and stops cleanly on SIGTERM.
4. nginx: proxy `/api/` to the port, `client_max_body_size 120m` (videos up to 50 MB), `proxy_read_timeout 300s` for ZIP downloads,
   `X-Forwarded-For` and `X-Forwarded-Proto`.
5. Checks: `GET /api/v1/health` (process) and `GET /api/v1/health/ready` (process and database).

### Running with PM2

`ecosystem.config.cjs` runs one process, `ipp-backend` (`dist/server.js`, `NODE_ENV=production`, restarted above 600 MB, 20 s to
stop cleanly). Keep it to one process: the rate limits are counted in its memory, so no cluster mode and no `-i`.

Run PM2 as the app's own user, never as root. First time:

```bash
pm2 start ecosystem.config.cjs   # start ipp-backend
pm2 save                         # the list PM2 brings back after a reboot
pm2 startup                      # prints one sudo command that starts PM2 at boot: run it once
pm2 install pm2-logrotate        # rotate the logs, e.g. pm2 set pm2-logrotate:max_size 20M; pm2 set pm2-logrotate:retain 14
```

Everyday commands:

| Task | Command |
|---|---|
| Is it running? | `pm2 ls` |
| Logs (last lines, then live) | `pm2 logs ipp-backend --lines 50` |
| Errors only | `pm2 logs ipp-backend --err --lines 100` |
| Restart (after a deploy or a `.env` change) | `pm2 startOrReload ecosystem.config.cjs --update-env` |
| Details (paths, uptime, restarts) | `pm2 describe ipp-backend` |

Settings:

- The server reads `.env` once, when it starts: after changing `.env`, restart it.
- Quote values that contain `#`, e.g. `DB_PASSWORD='…'`: unquoted, dotenv cuts the value at `#`.
- A variable already set in the process's environment wins over `.env`.
- `DB_SSL=true` verifies the database's certificate. For Amazon RDS, give Node the RDS CA bundle:
  `NODE_EXTRA_CA_CERTS=<path to global-bundle.pem>` in the PM2 app's `env` (a small config of your own that spreads
  `ecosystem.config.cjs` keeps the repo's settings).

Updating to the latest code of the branch:

1. Back up the database (`pg_dump -Fc`).
2. `git pull --ff-only`
3. `npm ci && npm run build && npm run db:migrate:prod`
4. `pm2 startOrReload ecosystem.config.cjs --update-env`
5. `GET /api/v1/health/ready` answers `"database":"ok"`.

If nothing changed in this repository (only the portal did), the API needs no rebuild and no restart.

Troubleshooting:

- **`/api/v1/health/ready` answers 503, sign-in and data calls answer 500, the log shows `password authentication failed`
  (code `28P01`)**: the database password was changed on the database server. Put the new password in `.env`
  (`DB_PASSWORD`, quoted), check it with `psql`, then restart. Don't restart before that: connections opened before the change
  keep working until they close, and a restart with the old password stops every database call. Update any `.pgpass` used for
  backups too. Running the API as its own database user, not the master user, keeps a master-password change or rotation from
  stopping it.
- **`pm2 ls` shows `errored`, or the restart count keeps rising**: read `pm2 logs ipp-backend --err --lines 100`. The server
  does not start while a migration is pending: run `npm run db:migrate:prod`.
- **nginx answers 502**: check `pm2 ls` (is `ipp-backend` online?) and that `PORT` in `.env` matches nginx's `proxy_pass`.

Back up the database **and** the two Aadhaar keys: without the keys the stored numbers cannot be read or matched.

Files in S3: `STORAGE_DRIVER=s3`, `AWS_REGION`, `AWS_BUCKET_NAME` (private bucket; block all public access). Without access keys the server's
instance role is used; it needs `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` on the bucket's objects and `s3:ListBucket` on the bucket.

Each centre has a folder named by its code, and each of its students a folder in it, named after them:
`candidates/SMG-01/Asha Patil 9876501234/` (first name, last name, mobile number; `… (2)` for a second student of the same name
and number). A student without a centre is under `candidates/No centre/`. The draft's uploads, the submitted documents and the
Auditor's replacements all go there, and they move when the Auditor corrects the name or the mobile number. Documents stored
earlier (`applications/<id>/…`, `candidates/IPP-000001_<name>/…`, and `candidates/<name>/…` from before the centre folders) keep
working where they are; `npm run storage:organise` counts them and `npm run storage:organise -- --yes` (on the server:
`storage:organise:prod`) moves them into their centre's and student's folders. Run it once after deploying the centre folders,
and again after a student's centre is changed.

## Copying the earlier system's data

Into an empty database (migrated and seeded, no students): put the `LEGACY_*` settings into `.env.legacy` (never committed):

```
LEGACY_DB_HOST=
LEGACY_DB_PORT=5432
LEGACY_DB_USER=
LEGACY_DB_PASSWORD=
LEGACY_DB_NAME=
# the earlier system's STUDENT_DATA_KEY
LEGACY_DATA_KEY=
# local + LEGACY_STORAGE_DIR, or s3 + LEGACY_AWS_REGION, LEGACY_AWS_BUCKET_NAME, LEGACY_AWS_KEY_PREFIX
LEGACY_STORAGE_DRIVER=local
LEGACY_STORAGE_DIR=
```

The earlier database is only read. `--dry-run` shows the numbers and everything that cannot be copied (for example a
form without a valid Aadhaar number, a file that is missing) and keeps nothing. `--yes` copies in one transaction: students (same password),
forms, files, document checks, approvals, batches, follow-ups, masters, panel users, settings.
