# 07 · Database: console, migrations, backups, restore

The database is PostgreSQL 18 on **Amazon RDS**, not on this server. The API connects to the database
`coep_program` as the user `postgres`, over an encrypted connection. The server has the `psql` and `pg_dump`
tools and a ready-made connection profile for the `deploy` user, so you never type the password.

> **Production data.** Reading is fine. Never run `UPDATE`, `DELETE`, `DROP`, `TRUNCATE` or `ALTER` by hand
> unless the developers asked for that exact statement, a fresh backup exists, and the project owner agreed.

## Open the SQL console

```bash
sudo -iu deploy
```

```bash
psql service=coep_program
```

**Expected:** a prompt `coep_program=>`. Useful read-only commands:

| What | Type |
|---|---|
| List tables | `\dt` |
| Describe a table | `\d applications` |
| Count rows | `select count(*) from applications;` |
| Quit | `\q` |

`service=coep_program` reads the host, database and user from `/home/deploy/.pg_service.conf` and the
password from `/home/deploy/.pgpass`.

## Which migrations have run?

The newest five (as `deploy`):

```bash
psql service=coep_program -c "select name, run_at from schema_migrations order by run_at desc limit 5;"
```

**Expected:** a small table, newest first, for example `0028_batch_run_dates.sql | 2026-12-16 10:00:58+00`.
The files themselves are in `src/db/migrations/` in this repo, numbered in the order they run.

## Are any migrations waiting to run?

As `deploy`, after the code is pulled **and built** (it checks the built code):

```bash
cd /opt/apps/ipp_api
NODE_EXTRA_CA_CERTS=/etc/ssl/rds/global-bundle.pem node dist/db/cli.js status
```

**Expected:** `The database is up to date.`, or `Pending: 0029_….sql, …`. This only reads.

## Run the migrations

This is step 8 of [guide 03](03-deploy-an-update.md). As `deploy`, in `/opt/apps/ipp_api`, after `npm run build`:

```bash
NODE_EXTRA_CA_CERTS=/etc/ssl/rds/global-bundle.pem npm run db:migrate:prod
```

Each migration runs once; running the command again does nothing more. Never edit or delete a row in
`schema_migrations` to "re-run" something: the `checksum` column guards against changed files.

Commands **not** to run on production: `db:fresh`, `db:fresh:prod` (they empty the database), and
`db:seed:prod` after the first install unless the developers ask for it.

## Take a backup

As `ubuntu`, one line (also step 3 of guide 03):

```bash
sudo bash -c 'umask 077; sudo -u deploy -H pg_dump service=coep_program -Fc > /opt/backups/rds/coep_program-before-pull-$(date -u +%Y%m%dT%H%M%SZ).dump'
```

For a backup at another moment, you may change `before-pull` in the name to say why (for example
`before-fix`). Check it:

```bash
sudo ls -lh /opt/backups/rds | tail -3
```

To be sure a backup file is complete, list its contents (it should print a large number of tables and data
entries, and no error):

```bash
sudo pg_restore -l /opt/backups/rds/<FILE>.dump | grep -c 'TABLE DATA'
```

### Other backups that already exist

| Backup | Who makes it | Where |
|---|---|---|
| Before-update dumps (above) | you, or the admin's script | `/opt/backups/rds/` on this server |
| Automatic daily database snapshots | Amazon RDS | AWS console → RDS → the database → Maintenance & backups (admin) |
| Settings files and uploaded files | the `app-files-backup` timer, daily | `/opt/backups/files/` (root only) |

Old dumps are not deleted automatically. When `/opt/backups/rds` grows large (`sudo du -sh /opt/backups/rds`),
ask the admin which old ones can go.

### Copy a backup to your own computer (if the team asks)

A backup contains personal data (including encrypted Aadhaar numbers). Keep it encrypted and delete it when
done. As `ubuntu` on the server, make a private copy you can download:

```bash
sudo install -m 0600 -o ubuntu /opt/backups/rds/<FILE>.dump /home/ubuntu/
```

On **your computer**:

```bash
scp -i ~/keys/<KEY_FILE>.pem ubuntu@<SERVER_ADDRESS>:/home/ubuntu/<FILE>.dump .
```

Then on the server remove the copy:

```bash
rm /home/ubuntu/<FILE>.dump
```

## Restore a backup (emergency only)

> **This replaces everything in the live database with the backup's contents.** Everything saved after the
> backup (registrations, approvals, uploads' records) is lost. Only with the project owner's approval, and
> preferably with the developers watching.

1. Stop the API so nothing writes during the restore (as `deploy`):

   ```bash
   pm2 stop ipp-backend
   exit
   ```

2. Take a backup of the current state first, even if it is broken (as `ubuntu`, change the name):

   ```bash
   sudo bash -c 'umask 077; sudo -u deploy -H pg_dump service=coep_program -Fc > /opt/backups/rds/coep_program-before-restore-$(date -u +%Y%m%dT%H%M%SZ).dump'
   ```

3. Restore (as `ubuntu`; replace `<FILE>` with the backup's name):

   ```bash
   sudo bash -c 'sudo -u deploy -H pg_restore --clean --if-exists --no-owner --single-transaction -d "service=coep_program" < /opt/backups/rds/<FILE>.dump'
   ```

   `--single-transaction` means: all or nothing. If it prints an error, nothing was changed.

4. Make sure the code matches the database. If the backup is from before an update, also roll the code back
   ([guide 04](04-branches-and-rollback.md#go-back-to-the-previous-version-rollback)).
5. Start the API again (as `deploy`):

   ```bash
   pm2 start ipp-backend
   pm2 save
   curl -s http://127.0.0.1:5101/api/v1/health/ready; echo
   ```

The admin can instead restore an RDS automatic snapshot to a point in time from the AWS console. That makes a
new database server and needs `DB_HOST` changed (guide 05), so it is an admin job.
