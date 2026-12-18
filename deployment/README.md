# Deploying IPP (Sarthi) by hand: start here

This folder is a step-by-step manual for putting IPP live on the COEP production server by typing every
command yourself. It covers the **API** (this repository) and the **portal** (the `amrutprojects/ipp_front`
repository, which has its own copy of the portal steps in its `deployment/` folder).

It is written for someone doing this for the first time. Every step says **where** to type, **what** to copy
and **what you should see**. Commands are in grey boxes: copy the whole box, paste it, press Enter, then read
what comes back before you go on.

| Live site | Address |
|---|---|
| Portal (students, centres) | https://sarthi.coeptech.ac.in |
| Staff panel login | https://sarthi.coeptech.ac.in/manage/login |
| API | https://api.sarthi.coeptech.ac.in/api/v1 |
| API health check | https://api.sarthi.coeptech.ac.in/api/v1/health/ready |

> **This repository is public.** These guides contain no passwords, keys, IP addresses or server IDs, and
> they never should. Get the server address and your SSH key (or AWS access) from the server admin. The
> admin's own notes are on the server in `/opt/server-setup/README.md`.

## Which guide do I need?

| I want to… | Read |
|---|---|
| Log in to the server | [01-connect-to-the-server.md](01-connect-to-the-server.md) |
| Find a folder, file, port, log, or where a password is kept | [02-server-map.md](02-server-map.md) |
| Put the latest code live (the usual job) | [03-deploy-an-update.md](03-deploy-an-update.md) |
| Switch to another branch, or go back to an older version | [04-branches-and-rollback.md](04-branches-and-rollback.md) |
| Add or change a setting in the `.env` file, find the database password | [05-env-settings-and-passwords.md](05-env-settings-and-passwords.md) |
| Restart, save or check PM2 | [06-pm2.md](06-pm2.md) |
| Back up the database, check or run migrations, restore | [07-database-backups-and-migrations.md](07-database-backups-and-migrations.md) |
| Something is broken | [08-troubleshooting.md](08-troubleshooting.md) |
| Install everything on a brand-new server | [09-first-time-install.md](09-first-time-install.md) |

## The six golden rules

1. **Run `git`, `npm` and `pm2` as the `deploy` user**, never as root. Switch with `sudo -iu deploy`.
   PM2 belongs to `deploy`; a PM2 run as root would be a second, empty one fighting the real one for the port.
2. **Back up the database before every update that brings new API code** (guide 03, step 3).
3. **Never edit code on the server.** Code only arrives from GitHub with `git pull`. If `git status` shows
   changed files, stop and ask.
4. **Never copy a password into chat, e-mail, a ticket, a screenshot or Git.** Read it on the server only
   when you need it.
5. **Close every editor when you are done** (`nano`: Ctrl+X). An editor left open for days can later write an
   old copy of the file next to it (for example `.env.save`) when the server shuts down.
6. **One deploy at a time.** Tell the team before you start, and check nobody else is deploying (guide 03,
   step 0).

## Quick checklist (for when you already know the steps)

Each line is explained in [03-deploy-an-update.md](03-deploy-an-update.md). `<KEY_FILE>` and
`<SERVER_ADDRESS>` come from the server admin.

```bash
ssh -i <KEY_FILE> ubuntu@<SERVER_ADDRESS>
```

```bash
sudo bash -c 'umask 077; sudo -u deploy -H pg_dump service=coep_program -Fc > /opt/backups/rds/coep_program-before-pull-$(date -u +%Y%m%dT%H%M%SZ).dump' && sudo ls -lh /opt/backups/rds | tail -2
```

```bash
sudo -iu deploy
```

```bash
cd /opt/apps/ipp_api && git status && git pull --ff-only
npm ci --no-audit --no-fund && npm run build
NODE_EXTRA_CA_CERTS=/etc/ssl/rds/global-bundle.pem npm run db:migrate:prod
pm2 startOrReload /opt/apps/ipp_api.pm2.config.cjs --update-env && pm2 save
curl -s http://127.0.0.1:5101/api/v1/health/ready; echo
```

```bash
cd /opt/apps/ipp_front && git status && git pull --ff-only
npm ci --no-audit --no-fund
set -a; . /etc/apps/ipp_front.env; set +a; npm run build
exit
```

```bash
sudo rsync -a --delete --chown=deploy:www-data --chmod=D2750,F0640 /opt/apps/ipp_front/dist/ /var/www/ipp_front/
```

Then open https://sarthi.coeptech.ac.in and https://api.sarthi.coeptech.ac.in/api/v1/health/ready in a browser.

## The one-command way (for the admin)

The server also has the admin's deploy script, which does steps 5 to 13 of guide 03 by itself (build,
migrations, PM2 reload, portal build and publish, nginx and checks). It does **not** pull code or take the
backup, so do steps 3 and 4 of guide 03 first (pull both repos as `deploy`), then run as `ubuntu`:

```bash
sudo bash -c 'cat /opt/server-setup/scripts/lib.sh /opt/server-setup/scripts/apps/deploy-ipp.sh > /root/deploy-ipp.run && bash /root/deploy-ipp.run; rm -f /root/deploy-ipp.run'
```

Only the portal changed? Pull `ipp_front` only, then:

```bash
sudo bash -c 'cat /opt/server-setup/scripts/lib.sh /opt/server-setup/scripts/apps/deploy-ipp.sh > /root/deploy-ipp.run && PORTAL_ONLY=1 bash /root/deploy-ipp.run; rm -f /root/deploy-ipp.run'
```

It ends with `### deploy-ipp done`. If it stops with `ERROR`, read the lines above it and see guide 08.
