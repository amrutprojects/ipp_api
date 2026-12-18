# 08 · Troubleshooting

Find the symptom, run the **check**, then the **fix**. Each block says which hat (user) you need.
When in doubt, stop and send the developers the exact error text (never a password).

**First look, always** (as `ubuntu`):

```bash
sudo server-status
```

It shows services, disk, memory, PM2 and certificates on one screen.

---

## The website shows "502 Bad Gateway"

nginx is up but the API is not answering.

Check (as `deploy`):

```bash
pm2 ls
pm2 logs ipp-backend --err --lines 50 --nostream
```

Fix:
- `ipp-backend` is `stopped` or `errored` → read the error lines, fix the cause (often a setting, the
  database password, or a failed build), then
  `pm2 startOrReload /opt/apps/ipp_api.pm2.config.cjs --update-env && pm2 save`.
- `ipp-backend` is missing from the list → `pm2 resurrect`, or add it again (guide [06](06-pm2.md)).

## The health check says 503, or logs say `password authentication failed for user "postgres"`

The database password was changed on AWS. Fix (as `ubuntu`): guide [05](05-env-settings-and-passwords.md),
"The database password was changed on AWS":

```bash
sudo /opt/server-setup/bin/ipp-db-password
```

## Logs say `ECONNREFUSED`, `ETIMEDOUT` or `getaddrinfo ENOTFOUND` for the database

The server cannot reach the database. Check (as `deploy`):

```bash
psql service=coep_program -c 'select 1;'
```

- Works → the API's `DB_HOST`/`DB_PORT` in `/etc/apps/ipp_api.env` differ from the working profile; compare
  them (guide 05).
- Also fails → the database is stopped or being modified on AWS, or its network rules changed. That is an
  admin job (AWS console → RDS).

## Logs say `self-signed certificate` or `unable to get local issuer certificate`

Node does not trust the database's certificate. The PM2 config passes
`NODE_EXTRA_CA_CERTS=/etc/ssl/rds/global-bundle.pem`. Check the file exists and is not empty:

```bash
grep -c 'BEGIN CERTIFICATE' /etc/ssl/rds/global-bundle.pem
```

**Expected:** a number above 100. Also make sure you restart with the config file
(`pm2 startOrReload /opt/apps/ipp_api.pm2.config.cjs --update-env`), not with a plain `pm2 start dist/server.js`.

## `git pull` says "Not possible to fast-forward"

The branch on GitHub was rewritten (force-pushed), or someone made commits on the server. Check (as
`deploy`, in the repo folder):

```bash
git status
git log --oneline -5
git log --oneline -5 origin/feature/officer-approvals
```

Fix: ask the developers whether the GitHub branch was rewritten on purpose. **Only if they confirm** that the
GitHub version is the right one, and `git status` shows no changes you need:

```bash
git reset --hard origin/feature/officer-approvals
```

Then continue the deploy from step 5 of guide [03](03-deploy-an-update.md).

## `git pull` says "Your local changes … would be overwritten"

Files were edited on the server. See what changed:

```bash
git status
git diff
```

Send the output to the developers. Do not delete it yourself. If they say the changes can go, save them aside
first and then pull:

```bash
git stash push -m "server edits $(date -u +%F)"
git pull --ff-only
```

(`git stash list` shows saved changes; the developers can recover them from there.)

## `npm ci` fails

| Message contains | Meaning | Fix |
|---|---|---|
| `package.json and package-lock.json … are not in sync` | the developers forgot to update the lock file | they must fix it on GitHub; then pull again |
| `ENOSPC` | the disk is full | see "The disk is full" below |
| `ETIMEDOUT`, `ECONNRESET`, `EAI_AGAIN` | the internet connection failed | run `npm ci --no-audit --no-fund` again |
| `EACCES` / permission denied | you are not `deploy`, or files are owned by root | `whoami` must say `deploy`; ask the admin to fix ownership: `sudo chown -R deploy:deploy /opt/apps/ipp_api` |

## `npm run build` fails (`error TS…`)

The new code does not compile. **Do not restart PM2.** The old version keeps running. Send the error to the
developers, or roll back the code (guide [04](04-branches-and-rollback.md)) and build again so that `dist`
matches the running version.

If the error says `tsc: not found`: development packages are missing because `NODE_ENV=production` was set in
your shell. Run `unset NODE_ENV` and then `npm ci --no-audit --no-fund` and `npm run build` again.

## A migration fails

**Do not restart PM2.** The old code is still running. Copy the full error and send it to the developers.
Migrations run inside a transaction, so a failed one normally changes nothing. If the developers say the
database was left half-changed, restore the backup from step 3 of guide 03 (guide [07](07-database-backups-and-migrations.md),
owner's approval needed).

## `ipp-backend` keeps restarting (the `↺` number climbs)

```bash
pm2 logs ipp-backend --err --lines 80 --nostream
```

| Error says | Fix |
|---|---|
| `EADDRINUSE … 5101` | another copy holds the port; see the next section |
| `Cannot find module …dist/server.js` | the build is missing: `npm run build`, then restart |
| a setting is "required" or "invalid" | a `.env` value is missing or wrong (guide 05) |
| `JavaScript heap out of memory` or restarts at about 600 MB | memory limit; tell the developers |
| `relation "…" does not exist` / `column … does not exist` | migrations did not run: step 8 of guide 03 |

## `EADDRINUSE: address already in use :::5101`

Two copies of the API: the real one under `deploy`'s PM2, plus one started some other way (by hand with
`npm start`, or by a PM2 run as another user). Find who holds the port (as `ubuntu`):

```bash
sudo ss -ltnp | grep ':5101'
```

The line ends with `pid=<NUMBER>`. See who owns that process:

```bash
ps -o user,pid,etime,cmd -p <NUMBER>
```

- Owner `deploy` and it is the PM2 `ipp-backend` (`pm2 describe ipp-backend` shows the same pid): the port is
  fine; the copy that failed is the extra one. Find it with `ps aux | grep -E 'node|PM2' | grep -v grep`.
- Any other copy: stop it with `sudo kill <NUMBER>` (wait 20 seconds, check again with `ss`).

Then, as `deploy`: `pm2 startOrReload /opt/apps/ipp_api.pm2.config.cjs --update-env && pm2 save`.

(On this server PM2 is installed only for `deploy`, so `sudo pm2` answers `command not found`. That is
intended.)

## `pm2: command not found`

You are not `deploy`, or Node was not loaded. Fix: `exit` back to `ubuntu`, then `sudo -iu deploy` (with the
`-i`).

## The portal shows the old version after publishing

- Hard-refresh the browser: Ctrl+Shift+R / Cmd+Shift+R.
- Check the live file's time: `sudo ls -l /var/www/ipp_front/index.html`.
- Check you built and published from the right folder: the rsync line in guide 03 step 12, with the slashes.

## The portal loads but every action fails, or the browser console says "CORS"

The portal was built with the wrong API address, or the API does not allow the portal's address.

```bash
cat /etc/apps/ipp_front.env
sudo grep -E '^(CORS_ORIGINS|PORTAL_URL)=' /etc/apps/ipp_api.env
```

**Expected:** `VITE_API_BASE_URL=https://api.sarthi.coeptech.ac.in/api/v1`, and `CORS_ORIGINS` contains
`https://sarthi.coeptech.ac.in`. Fix the wrong one (guide 05), then rebuild and publish the portal, or restart
the API.

## The website shows "403 Forbidden" or a blank page after publishing

nginx cannot read the files: they were copied without the right owner or permissions. Publish again with the
exact command from guide 03 step 12 (it sets `deploy:www-data` and the permissions).

## Too many requests (429) / "Please try again later"

The API's rate limit was reached (many requests from one address, for example an office network or an
automation tool). Wait 15 minutes. If it keeps happening, the limits are `RATE_LIMIT_MAX` and
`AUTH_RATE_LIMIT_MAX` in `/etc/apps/ipp_api.env` (guide 05). Discuss with the team before raising them.

## The disk is full

```bash
df -h /
```

Look at the biggest folders:

```bash
sudo du -sh /opt/backups/* /var/log/* /home/deploy/.npm 2>/dev/null | sort -h | tail
```

Safe space savers (as `ubuntu`):
- System journal: `sudo journalctl --vacuum-size=200M`
- npm's download cache: `sudo -iu deploy npm cache clean --force`
- Old database dumps: ask the admin which can be deleted.

## The HTTPS certificate expired or the browser warns about the certificate

```bash
sudo certbot certificates
```

Test that renewal works (changes nothing):

```bash
sudo certbot renew --dry-run
```

Renew for real and reload nginx (as `ubuntu`):

```bash
sudo certbot renew && sudo systemctl reload nginx
```

## nginx will not start or reload

```bash
sudo nginx -t
```

It names the file and line with the problem. Never edit nginx files without the admin; after any edit, run
`sudo nginx -t` before `sudo systemctl reload nginx`.

## The server was restarted: is everything back?

```bash
systemctl status pm2-deploy --no-pager
sudo -iu deploy pm2 ls
curl -s http://127.0.0.1:5101/api/v1/health/ready; echo
```

If PM2's list is empty: `sudo -iu deploy pm2 resurrect`.

## I found a file ending in `.save` (for example `/opt/apps/ipp_api/.env.save`)

`nano` writes `<file>.save` when it is closed by force (for example by a server shutdown) while it still had
unsaved changes. It is an **old copy** and may contain old passwords. Do not use it as the settings file. Show
it to the admin, who checks nothing in it is needed and then removes it, for example:

```bash
sudo shred -u /opt/apps/ipp_api/.env.save
```
