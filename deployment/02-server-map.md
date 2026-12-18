# 02 · Server map: where everything is

The COEP server is one Ubuntu machine. It runs IPP (this guide) and LMS Lite (a separate product with its own
guide: leave its files alone unless you are deploying LMS). The database is **not** on this machine: it is on
Amazon RDS (PostgreSQL), reached over AWS's private network.

## Users

| User | Used for |
|---|---|
| `ubuntu` | logging in (SSH) |
| `root` | admin work, reached with `sudo -i` |
| `deploy` | owns the code and runs the apps with PM2, reached with `sudo -iu deploy` |

`deploy` has Node.js and PM2 installed through `nvm` (Node version manager). They work only after
`sudo -iu deploy` (the `-i` loads them).

## IPP API

| What | Where / value |
|---|---|
| Code (this repo) | `/opt/apps/ipp_api` |
| Branch deployed | `feature/officer-approvals` (check: `git branch --show-current`) |
| GitHub remote | `https://github.com/amrutprojects/ipp_api.git` (public, pull needs no key) |
| Settings file (`.env`) | `/etc/apps/ipp_api.env` (owner `root`, readable by `deploy`) |
| Shortcut to the settings file | `/opt/apps/ipp_api/.env` → `/etc/apps/ipp_api.env` |
| Built code | `/opt/apps/ipp_api/dist` (made by `npm run build`) |
| PM2 process name | `ipp-backend` |
| PM2 config used on this server | `/opt/apps/ipp_api.pm2.config.cjs` (wraps the repo's `ecosystem.config.cjs`, adds log paths) |
| Port | `5101` (only reachable from the server itself; nginx forwards to it) |
| Health check (on the server) | `curl -s http://127.0.0.1:5101/api/v1/health/ready` |
| Logs | `/var/log/apps/ipp_api/out.log` and `error.log` (rotated daily, 14 kept, older ones `.gz`) |
| Uploaded files | an Amazon S3 bucket: `STORAGE_DRIVER=s3`, bucket name in `AWS_BUCKET_NAME` in the settings file (the local folder `/var/lib/apps/ipp_api/storage` is only used with `STORAGE_DRIVER=local`) |
| Database certificate bundle | `/etc/ssl/rds/global-bundle.pem` (lets Node trust Amazon RDS) |

## IPP portal

| What | Where / value |
|---|---|
| Code | `/opt/apps/ipp_front` (repo `amrutprojects/ipp_front`, same branch name) |
| Build setting | `/etc/apps/ipp_front.env`: one line, `VITE_API_BASE_URL=https://api.sarthi.coeptech.ac.in/api/v1` |
| Build output | `/opt/apps/ipp_front/dist` (made by `npm run build`) |
| Published website files | `/var/www/ipp_front` (owner `deploy`, group `www-data`, so nginx can read them) |
| Notes | `/` sends visitors to `/landing.html`; the staff panel is `/manage/login` |

## Database

| What | Value |
|---|---|
| Engine | PostgreSQL 18 on Amazon RDS |
| Database name | `coep_program` |
| User the API uses | `postgres` (the RDS main user) |
| Connection details | in `/etc/apps/ipp_api.env`: `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, `DB_SSL=true` |
| Quick SQL console | `sudo -iu deploy` then `psql service=coep_program` |
| psql connection settings | `/home/deploy/.pg_service.conf` (host, database, user) and `/home/deploy/.pgpass` (password) |
| Migrations table | `schema_migrations` (columns `name`, `checksum`, `run_at`) |
| Migration files | `src/db/migrations/*.sql` in this repo |
| Backups taken before updates | `/opt/backups/rds/coep_program-*.dump` (root only) |

The PostgreSQL that is installed on the server itself (`postgresql@18-main`) is **switched off on purpose**.
IPP does not use it. Do not start it.

## Websites (nginx)

| Site | nginx file | Serves |
|---|---|---|
| `sarthi.coeptech.ac.in` | `/etc/nginx/sites-available/sarthi.coeptech.ac.in.conf` | files in `/var/www/ipp_front` |
| `api.sarthi.coeptech.ac.in` | `/etc/nginx/sites-available/api.sarthi.coeptech.ac.in.conf` | forwards `/api/` to `127.0.0.1:5101` |

HTTPS certificates are from Let's Encrypt (`/etc/letsencrypt/live/<site>/`) and renew themselves
(`snap.certbot.renew.timer`).

## Where the passwords and keys are

They are only on the server, in files only `root` (and for app settings, `deploy`) can read. Guide 05 shows how
to read one safely.

| Secret | Where |
|---|---|
| Database password | `DB_PASSWORD` in `/etc/apps/ipp_api.env`, and the last part of the line in `/home/deploy/.pgpass` |
| Session signing key | `SESSION_SECRET` in `/etc/apps/ipp_api.env` |
| Aadhaar encryption keys | `AADHAAR_DATA_KEY`, `AADHAAR_INDEX_KEY` in `/etc/apps/ipp_api.env` (**never change these**) |
| SMS / e-mail keys | `SMS_AUTH_KEY`, `SMTP_PASS` in the same file |
| S3 file-storage keys | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` in the same file |
| First panel Super Admin login | `/root/ipp-fresh-logins.txt` (root only); later users are made in the panel |

## Helper tools the admin installed

| Tool | What it does |
|---|---|
| `sudo server-status` | one-screen overview: services, disk, memory, PM2, certificates |
| `sudo /opt/server-setup/bin/ipp-db-password` | the database password was changed on AWS: enter the new one, it updates everything and restarts the API |
| `sudo /opt/server-setup/bin/ipp-super-admin <email>` | makes the first panel Super Admin (only while there is no panel user at all) |
| `/opt/server-setup/scripts/apps/deploy-ipp.sh` | the admin's automatic deploy (see the README of this folder) |
| `/opt/server-setup/README.md` | the admin's notes, with the server details left out of these public guides |

## Things that start by themselves when the server boots

nginx, the firewall (`ufw`), `fail2ban`, the PM2 service `pm2-deploy` (which starts `ipp-backend` and
`lms-lite-api` from PM2's saved list), certificate renewal and the 15-minute health check. After a reboot you
normally do nothing; guide 06 shows how to check.
