# 04 · Branches, switching to production, and going back (rollback)

## Which branch is "production" on this server?

Both repos (`ipp_api` and `ipp_front`) run the branch **`feature/officer-approvals`**. It is also the default
branch on GitHub. A `main` branch exists but is **not** what this server runs. Only switch if the developers
tell you to.

All commands on this page are run as `deploy`, inside the repo folder:

```bash
sudo -iu deploy
```

```bash
cd /opt/apps/ipp_api
```

(For the portal, use `cd /opt/apps/ipp_front` instead. Everything else is the same.)

## See where you are

| Question | Command |
|---|---|
| Which branch is checked out? | `git branch --show-current` |
| Which version is checked out? | `git log -1 --format='%h %cs %s'` |
| Which branches exist on GitHub? | `git fetch origin && git branch -r` |
| What is the newest commit of a branch on GitHub? | `git log -1 --oneline origin/<branch>` |
| Are there files changed on the server? | `git status` (must say `working tree clean`) |
| The last 10 versions | `git log --oneline -10` |
| Everything this checkout has been on, newest first | `git reflog -15` |

`git branch --show-current` prints **nothing** when you are on a single old commit instead of a branch (after a
rollback, below). That is called "detached HEAD".

## Switch to another branch (for example "production is now `main`")

Do this only when the developers ask you to. Moving to another branch can bring database migrations with it.

1. Back up the database first ([guide 03, step 3](03-deploy-an-update.md#step-3--back-up-the-database-api-updates-only)).
2. Make sure there are no local changes:

   ```bash
   git status
   ```

3. Fetch and switch:

   ```bash
   git fetch origin
   git switch <branch>
   git pull --ff-only
   git branch --show-current
   ```

   `git switch <branch>` makes a local copy of the GitHub branch the first time. The last command must print
   the new branch name.
4. Continue with [guide 03](03-deploy-an-update.md) from **step 5** (install, build, migrations, restart). For
   the portal, from **step 11**.
5. Tell the admin, so the admin's notes and deploy script are updated with the new branch name.

## Go back to the previous version (rollback)

Use this when an update is live and broken, and the developers cannot fix it quickly.

### 1. Find the version to go back to

The one you wrote down in guide 03, step 1. Or look at the history:

```bash
git reflog -15
```

Lines like `HEAD@{1}: pull --ff-only: Fast-forward` show each update. The commit id at the start of the line
**below** the latest `pull` is the version before it.

### 2. Put the code back to that version

```bash
git switch --detach <commit>
git log -1 --format='%h %cs %s'
```

This changes only the files on the server. Nothing on GitHub changes.

### 3. Rebuild and restart

API:

```bash
npm ci --no-audit --no-fund
npm run build
pm2 startOrReload /opt/apps/ipp_api.pm2.config.cjs --update-env && pm2 save
curl -s http://127.0.0.1:5101/api/v1/health/ready; echo
```

Portal: build as in [guide 03 step 11](03-deploy-an-update.md#step-11--get-and-build-the-new-portal), skipping
the `git pull` line, then publish as in step 12.

### 4. What about the database?

Rolling back the code does **not** undo migrations that the broken update already ran. Usually the old code
still works with the newer database (migrations add things). If the old code fails with database errors, the
options are:

- **Best:** ask the developers for a fix and deploy it (no data lost).
- **Last resort:** restore the backup taken before the update ([guide 07](07-database-backups-and-migrations.md#restore-a-backup-emergency-only)).
  Everything saved after that backup is lost. Never do this without the project owner's approval.

### 5. Coming back to normal later

When the developers have a fixed version on the production branch:

```bash
git switch feature/officer-approvals
git pull --ff-only
```

Then deploy as usual ([guide 03](03-deploy-an-update.md) from step 5).

## When `git pull --ff-only` refuses

`--ff-only` means: only move forward if the server's version is an ancestor of the GitHub version. It refuses
if someone rewrote the branch history on GitHub (a "force push"), or if someone made commits on the server.
This protects you from mixing histories. See [guide 08](08-troubleshooting.md#git-pull-says-not-possible-to-fast-forward).
