# 05 · Settings (`.env`) and passwords

## What the `.env` file is

The API reads its settings (database address, password, secret keys, limits) from a settings file when it
**starts**. On this server that file is:

| File | Used by | Secret? |
|---|---|---|
| `/etc/apps/ipp_api.env` | the API (`/opt/apps/ipp_api/.env` is a shortcut to it) | **yes** |
| `/etc/apps/ipp_front.env` | the portal **build** (only `VITE_API_BASE_URL`) | no |

Keeping the real file in `/etc/apps` (not in the code folder) means a `git pull` can never overwrite or
publish it. Never copy it into the repo, and never commit a `.env` file.

All commands on this page are run as `ubuntu` (the file belongs to `root`, so they use `sudo`).

## See which settings exist (names only, no values)

```bash
sudo grep -vE '^\s*#|^\s*$' /etc/apps/ipp_api.env | cut -d= -f1
```

## See one setting's value

Replace `PORT` with the name you need:

```bash
sudo grep '^PORT=' /etc/apps/ipp_api.env
```

For secret values, make sure nobody is looking at your screen and you are not sharing it, and clear the
screen afterwards with `clear`.

## Change or add a setting

### 1. Make a backup copy of the file

```bash
sudo cp -p /etc/apps/ipp_api.env /etc/apps/ipp_api.env.bak-$(date -u +%Y%m%dT%H%M%SZ)
```

### 2. Open it in the `nano` editor

```bash
sudo nano /etc/apps/ipp_api.env
```

| In nano | Keys |
|---|---|
| Move around | arrow keys |
| Find a setting | Ctrl+W, type the name (e.g. `RATE_LIMIT_MAX`), Enter |
| Jump to the end (to add a new line) | Alt+/ (on a Mac: Esc then /) |
| Save | Ctrl+O, then Enter |
| Quit | Ctrl+X (if it asks "Save modified buffer?", press Y then Enter) |

### 3. The rules for a line

- One setting per line: `NAME=value`, no spaces around `=`.
- If the value contains `#`, spaces, `$` or quotes, wrap it in **single quotes**: `SMTP_PASS='ab#c d$e'`.
  An unquoted `#` starts a comment and the rest of the value is lost.
- Each name only once. Search first (Ctrl+W); change the existing line instead of adding a second one.
- Lines starting with `#` are comments and are ignored.

### 4. Check the result

Replace `RATE_LIMIT_MAX` with your setting. It must show **exactly one** line:

```bash
sudo grep -n '^RATE_LIMIT_MAX=' /etc/apps/ipp_api.env
```

And make sure nano left no emergency copy behind (should print nothing):

```bash
sudo ls -a /etc/apps/ /opt/apps/ipp_api/ | grep -E '\.save|\.swp'
```

### 5. Restart the API so it reads the change

```bash
sudo -iu deploy
```

```bash
pm2 startOrReload /opt/apps/ipp_api.pm2.config.cjs --update-env && pm2 save
curl -s http://127.0.0.1:5101/api/v1/health/ready; echo
exit
```

**Expected:** `"status":"ok","database":"ok"`. If the API does not come back, put the backup copy back (step
6) and restart again.

### 6. Undo a change (put the backup back)

List the backups, newest last:

```bash
sudo ls -l /etc/apps/ | grep ipp_api.env
```

Copy the one you want back (use its full name from the list), then restart as in step 5:

```bash
sudo cp -p /etc/apps/ipp_api.env.bak-<TIME> /etc/apps/ipp_api.env
```

## Add a whole new setting from a release

When `git diff … -- .env.example` (guide 03, step 2) shows a new line such as `+NEW_FEATURE_ENABLED=false`:

1. Ask the developers what value production needs.
2. Add it with steps 1–5 above.
3. Settings the code reads with a default can usually be left out; ask if unsure.

## The invoicing system's key

`INVOICING_API_KEY` lets the invoicing system read which batches have started and ended
(`GET /api/v1/ipp/integrations/invoicing/batches`; read-only, no student data). Without it that one address
answers 503 and everything else works as always.

1. Make a key (at least 32 characters):

   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
   ```

2. Add it as `INVOICING_API_KEY=<the key>` with steps 1–5 above.
3. Give the key to the person who sets up the invoicing system, separately from the address.

To replace it, change the line, restart, and enter the new key in the invoicing system.

## Dissolve approved batch: on or off

`DISSOLVE_APPROVED_BATCH=true` lets the Centre Auditor permanently delete a batch that is final approved and has not
started, with every earlier officer approval, rejection and reason of its students. It cannot be undone. Only `true` or `1` switches it on; without the line, or with any other value, it is off.

1. Take a database backup first (guide 07).
2. API: add or change `DISSOLVE_APPROVED_BATCH=true` with steps 1–5 above (they restart the API).
3. Portal: set `VITE_DISSOLVE_APPROVED_BATCH=true` in `/etc/apps/ipp_front.env`, then **build and publish the portal
   again** (the portal's own `deployment/README.md`). A restart is not enough.

To switch it off, set both to `false` and do the same. The API's setting alone already stops every deletion; the
portal's only hides the button. More: `docs/DISSOLVE_APPROVED_BATCH.md`.

## Settings you must never change on a live system

| Setting | Why |
|---|---|
| `AADHAAR_DATA_KEY`, `AADHAAR_INDEX_KEY` | stored Aadhaar numbers can no longer be read or matched |
| `DB_NAME`, `DB_HOST` | the API would connect to a different (or empty) database |
| `SESSION_SECRET` | not dangerous, but signs everybody out at once |

## Where the passwords are

| Secret | How to read it (as `ubuntu`) |
|---|---|
| Database password | `sudo grep '^DB_PASSWORD=' /etc/apps/ipp_api.env` |
| Database host, name, user | `sudo grep -E '^DB_(HOST\|PORT\|NAME\|USER\|SSL)=' /etc/apps/ipp_api.env` |
| The same password for `psql`/`pg_dump` | last field of `sudo cat /home/deploy/.pgpass` |
| First panel Super Admin | `sudo cat /root/ipp-fresh-logins.txt` |

The database user is `postgres`, the main user of the Amazon RDS database. The password is set in the AWS
console (RDS → Databases → the database → Modify). If someone changes it there, the API stops working until
the server gets the new one (next section).

## The database password was changed on AWS

Symptoms: the health check answers with status 503 instead of `"database":"ok"`, logins fail with a server
error, and
`pm2 logs ipp-backend` shows `password authentication failed for user "postgres"`.

Run this tool as `ubuntu`. It asks for the new password twice (nothing shows while you type), tests it
against the database, and only if the test passes it updates **both** places (the `.env` file and
`/home/deploy/.pgpass`, with backups), restarts the API and waits until it is ready:

```bash
sudo /opt/server-setup/bin/ipp-db-password
```

Only want to test a password without changing anything?

```bash
sudo DRY_RUN=1 /opt/server-setup/bin/ipp-db-password
```

The tool refuses passwords containing a single quote (`'`); choose another password on AWS if needed.

## Changing the portal's API address

The portal has the API address built into its files. To change it:

1. `sudo nano /etc/apps/ipp_front.env` and set `VITE_API_BASE_URL=https://…/api/v1`
2. Build and publish the portal again: [guide 03](03-deploy-an-update.md), steps 11 and 12 (skip `git pull` if
   no new code is wanted).

No API restart is needed for this, but the API's `CORS_ORIGINS` must list the portal's own address
(`https://sarthi.coeptech.ac.in`), otherwise browsers block the calls.

## Values that come from PM2, not from `.env`

`NODE_ENV` and `NODE_EXTRA_CA_CERTS` are set in `/opt/apps/ipp_api.pm2.config.cjs` (and the repo's
`ecosystem.config.cjs`). A value already set by PM2 **wins** over the same name in `.env`. Do not add those two
to `.env`.
