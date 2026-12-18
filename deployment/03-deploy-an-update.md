# 03 · Deploy an update (the usual job)

Use this when the developers have merged new work into the production branch (`feature/officer-approvals`)
and want it live. It takes about 10–15 minutes. The API is unavailable for a few seconds during step 9; the
portal does not go down at all.

**Before you start, ask the developers three questions:**
1. Which parts changed: the **API**, the **portal**, or both?
2. Are there new **database migrations**? (Step 2 also shows you.)
3. Are there new **settings** for the `.env` file? (Step 2 also shows you.)

| What changed | Do these steps |
|---|---|
| API and portal | all steps, 0–14 |
| Only the API | 0–10, then 13–14 |
| Only the portal | 0–2, then 11–14 (no backup, no restart needed) |
| Only a setting, no code | guide [05](05-env-settings-and-passwords.md) |

---

## Step 0 · Make sure nobody else is deploying

Tell your team you are starting. Log in ([guide 01](01-connect-to-the-server.md)); you are `ubuntu`. Run:

```bash
pgrep -af 'deploy-ipp|deploy-lms|npm ci|vite build|tsc -p'
```

**Expected:** nothing at all. If lines appear, someone is in the middle of a deploy: wait and ask.

## Step 1 · Become `deploy` and look at the API checkout

```bash
sudo -iu deploy
```

```bash
cd /opt/apps/ipp_api
git status
```

**Expected:**

```text
On branch feature/officer-approvals
Your branch is up to date with 'origin/feature/officer-approvals'.

nothing to commit, working tree clean
```

- Another branch name? Stop: read guide [04](04-branches-and-rollback.md) and check with the developers.
- `Changes not staged` or `modified:` lines? Someone edited files on the server. **Stop and ask.** Do not
  continue, do not delete anything.

**Write down the current version.** If the update goes wrong, this is what you go back to:

```bash
git log -1 --format='%h %cs %s'
```

Example output: `febe3ad 2026-12-17 Merge pull request #22 …`. Keep the first word (`febe3ad`).

## Step 2 · See what is new

```bash
git fetch origin
git log --oneline HEAD..origin/feature/officer-approvals
```

**Expected:** one line per new commit. **Nothing printed means there is nothing new** for the API.

New database migrations in this update (any file listed here will run in step 8):

```bash
git diff --stat HEAD origin/feature/officer-approvals -- src/db/migrations
```

New or changed settings (lines starting with `+` are new settings you may need to add, see step 7):

```bash
git diff HEAD origin/feature/officer-approvals -- .env.example
```

Now the same for the portal:

```bash
cd /opt/apps/ipp_front
git status
git log -1 --format='%h %cs %s'
git fetch origin
git log --oneline HEAD..origin/feature/officer-approvals
```

Write down the portal's current version too. Then go back to the `ubuntu` hat:

```bash
exit
```

## Step 3 · Back up the database (API updates only)

You are `ubuntu`. This saves a full copy of the database into a root-only folder. Copy it exactly, it is one
line:

```bash
sudo bash -c 'umask 077; sudo -u deploy -H pg_dump service=coep_program -Fc > /opt/backups/rds/coep_program-before-pull-$(date -u +%Y%m%dT%H%M%SZ).dump'
```

It takes a few seconds and prints nothing. Check the new file is there and is not tiny:

```bash
sudo ls -lh /opt/backups/rds | tail -3
```

**Expected:** a line like `-rw------- 1 root root 1.8M Dec 18 14:26 coep_program-before-pull-20261218T142644Z.dump`.
A size of `0` means the backup failed: stop and see guide [08](08-troubleshooting.md) ("pg_dump failed").

## Step 4 · Get the new API code

```bash
sudo -iu deploy
```

```bash
cd /opt/apps/ipp_api
git pull --ff-only
```

**Expected:** `Updating febe3ad..1a2b3c4` then `Fast-forward` and a list of changed files.
(`Already up to date.` means there was nothing new.)

If it says `Not possible to fast-forward` or `would be overwritten`, stop: guide [08](08-troubleshooting.md).

## Step 5 · Install the packages

```bash
npm ci --no-audit --no-fund
```

Takes 1–2 minutes. **Expected** last line: `added 429 packages in 5s` (the numbers vary).

This deletes `node_modules` and installs exactly what `package-lock.json` lists. It does not touch the running
API, which keeps working from memory.

## Step 6 · Build

```bash
npm run build
```

**Expected:** a few lines starting with `>` and finally `assets copied`, with **no** lines containing
`error TS`.

> If you see errors here, **do not continue to step 9.** The old version is still running and stays running.
> Send the error to the developers, or roll back the code (guide [04](04-branches-and-rollback.md)) and build
> again so that `dist` matches what is running.

## Step 7 · Add new settings (only if step 2 showed new ones)

If the developers or `.env.example` asked for new settings, add them now, **before** the restart. Follow guide
[05](05-env-settings-and-passwords.md), "Change or add a setting" (you need the `ubuntu` hat for that: type
`exit`, do it, then `sudo -iu deploy` and `cd /opt/apps/ipp_api` again).

## Step 8 · Run the database migrations

```bash
NODE_EXTRA_CA_CERTS=/etc/ssl/rds/global-bundle.pem npm run db:migrate:prod
```

**Expected:** `The database is up to date.` (nothing to do) or `Migrations run: 0029_….sql, …` (the files it just
ran, each in its own transaction).

If it prints an error: **stop, do not restart.** Copy the error for the developers. The backup from step 3
is your safety net (guide [07](07-database-backups-and-migrations.md)).

## Step 9 · Restart the API with PM2

```bash
pm2 startOrReload /opt/apps/ipp_api.pm2.config.cjs --update-env
```

**Expected:**

```text
[PM2] Applying action reloadProcessId on app [ipp-backend](ids: [ 1 ])
[PM2] [ipp-backend](1) ✓
```

Then save PM2's list, so the server starts the same thing after a reboot:

```bash
pm2 save
```

**Expected:** `[PM2] Successfully saved in /home/deploy/.pm2/dump.pm2`

## Step 10 · Check the API

```bash
pm2 ls
```

**Expected:** `ipp-backend` shows `online`, and its uptime is a few seconds. The `↺` (restarts) number went up
by one. That is normal. It should not keep climbing every few seconds.

```bash
curl -s http://127.0.0.1:5101/api/v1/health/ready; echo
```

**Expected:**

```text
{"success":true,"status":200,"message":"Service is ready","data":{"status":"ok","database":"ok"}}
```

If you get nothing or an error, wait 10 seconds and try again; the API needs a moment to start. Then look at
the newest log lines:

```bash
pm2 logs ipp-backend --lines 30 --nostream
```

Errors here (for example `password authentication failed`, `relation … does not exist`) → guide
[08](08-troubleshooting.md).

## Step 11 · Get and build the new portal

Still `deploy`:

```bash
cd /opt/apps/ipp_front
git status
git pull --ff-only
npm ci --no-audit --no-fund
```

Load the build setting (the API address the portal will call) and build:

```bash
set -a; . /etc/apps/ipp_front.env; set +a
echo "$VITE_API_BASE_URL"
npm run build
```

**Expected:** the `echo` prints `https://api.sarthi.coeptech.ac.in/api/v1`, and the build ends with a line like
`✓ built in 3.51s`. A warning about chunks "larger than 500 kB" is normal.

Check the build output exists:

```bash
ls dist
```

**Expected:** `assets  favicon…  index.html  landing.html …`

Now go back to `ubuntu`:

```bash
exit
```

## Step 12 · Publish the portal

You are `ubuntu`. This copies the new build over the live website files, and gives nginx permission to read
them:

```bash
sudo rsync -a --delete --chown=deploy:www-data --chmod=D2750,F0640 /opt/apps/ipp_front/dist/ /var/www/ipp_front/
```

It prints nothing. Check the time on the live `index.html` is now:

```bash
sudo ls -l /var/www/ipp_front/index.html
```

> Keep the slashes exactly as written (`dist/` and `ipp_front/`). Without them `rsync` would put a `dist`
> folder inside the website instead of replacing its contents.

## Step 13 · Check in the browser

1. Open https://sarthi.coeptech.ac.in and press **Ctrl+Shift+R** (Windows/Linux) or **Cmd+Shift+R** (Mac) to
   skip the browser's cache. The landing page should load.
2. Open https://sarthi.coeptech.ac.in/manage/login. The login form should appear.
3. Open https://api.sarthi.coeptech.ac.in/api/v1/health/ready. You should see `"status":"ok","database":"ok"`.
4. If the developers told you what changed, look at that screen.

## Step 14 · Finish

- Close any editor you opened, then log out (`exit` until the window closes).
- Tell the team what is live now:

```text
IPP deployed: API <new commit> (was <old commit>), portal <new commit> (was <old commit>), migrations: <none / names>.
```

To find the new commit ids before you log out: `sudo -iu deploy git -C /opt/apps/ipp_api log -1 --format=%h` and
the same with `/opt/apps/ipp_front`.

> **Note for the admin:** the server's file-change monitor (AIDE) will report the new files in its next check.
> When the admin asks you to, accept them as the new normal with `sudo aideinit -y -f` (takes about
> 5 minutes).
