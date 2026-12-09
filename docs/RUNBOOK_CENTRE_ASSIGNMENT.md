# Runbook: assign existing students to centre SMG-01 (release `feature/super-admin-rbac`)

For the server team. These steps move the live IPP data to the new roles and centres model and put every existing student
in centre **SMG-01**. The data script is `src/program/assign-centres-cli.ts`, which is built into `dist/`.

What changes:

- **Migration `0017_roles_and_centres.sql`** (structure, and data that cannot be lost):
  - It adds the roles and permissions, and moves panel users to the new roles: ADMIN → Super Admin, VIEWER → Viewer.
  - It gives every panel user a username.
  - It adds the student's centre (`student_accounts.centre_id`). Students whose form already names a centre get that centre.
  - It copies today's settings (batch size, support, welcome, help, rejection) and the district technologies to every
    centre.
- **Script `centres:assign`** (data only): gives every student **without** a centre the centre SMG-01.
  - It updates the account, and the form's Center Name when the form has none.
  - Students that already have a centre keep it, and the script lists them.
  - Students already in a batch get an UPDATE message for Sarthi, so Sarthi learns their centre.
  - It runs in one transaction, so either everything changes or nothing does.
  - It is safe to run again: a second run changes nothing.
  - It writes one audit record (`edp.centres.assign`, by SYSTEM).

## 0. Before you start

- Deploy the backend code of this release and build it: `npm ci && npm run build`.
- Run every command from the backend folder (`ipp_api`), with the server's `.env` in place, pointing at the live database.
- Choose a quiet time. The migration takes a few seconds, and the script under a minute for thousands of students.

## 1. Back up the database

```bash
pg_dump -h <DB_HOST> -U <DB_USER> -d <DB_NAME> -Fc -f ipp_before_centres_$(date +%Y%m%d_%H%M).dump
```

Keep the file until the release has been checked.

## 2. Check that centre SMG-01 exists (read-only)

```sql
SELECT id, code, name, is_active FROM centres WHERE upper(code) = 'SMG-01' AND deleted_at IS NULL;
```

You should get exactly one row. If you get none, create the centre in the panel (Centres) first, or tell the development
team.

## 3. Run the migrations

```bash
npm run db:status          # lists 0017_roles_and_centres.sql as pending
npm run db:migrate:prod
npm run db:status          # nothing pending
```

The script in step 4 refuses to run while a migration is pending.

## 4. Dry run: see what would change (changes nothing)

```bash
npm run centres:assign:prod -- --centre SMG-01
```

Example output:

```
Centre: SMG-01 — Sumago Infotech Pvt Ltd
Students: 540
  already of SMG-01: 0
  kept at SMG-02 (Scope): 1
  without a centre: 539 (would be assigned)
Forms given the Center Name: 526
Sarthi UPDATE messages (students in a batch): 67
Nothing changed. Run again with --yes to assign.
```

Share this output with the development team before going on.

## 5. Apply

```bash
npm run centres:assign:prod -- --centre SMG-01 --yes
```

The output is the same as the dry run, with "→ assigned". Run it a second time: it should say `without a centre: 0`.

### Same thing in plain SQL (psql)

If the server team prefers SQL, `scripts/sql/assign_existing_students_to_centre.sql` does the same job:

- It is a dry run unless you pass `-v apply=true`.
- It runs in one transaction and is safe to run again.
- It works **before** the release: it sets the form's Center Name, and migration 0017 then copies it to each student.
- It works **after** the release: it also sets the account centre of students with no form.

```bash
psql -h <DB_HOST> -U <DB_USER> -d <DB_NAME> -v ON_ERROR_STOP=1 -f scripts/sql/assign_existing_students_to_centre.sql
psql -h <DB_HOST> -U <DB_USER> -d <DB_NAME> -v ON_ERROR_STOP=1 -v apply=true -f scripts/sql/assign_existing_students_to_centre.sql
```

If you run it before the release, run it once more after step 3, so the students who have no form yet (about 13) get
the centre too.

## 6. Check the result (read-only)

```sql
-- Every student has a centre (expected: no row with an empty centre).
SELECT c.code, count(*) AS students
FROM student_accounts s LEFT JOIN centres c ON c.id = s.centre_id
WHERE s.deleted_at IS NULL GROUP BY c.code ORDER BY c.code;

-- Each form names the same centre as its account (expected: 0).
SELECT count(*) AS mismatched
FROM applications a JOIN student_accounts s ON s.id = a.account_id
WHERE a.deleted_at IS NULL AND a.centre_id IS DISTINCT FROM s.centre_id;

-- Every batch belongs to one centre, and its students are of that centre (expected: 0).
SELECT count(*) AS students_of_another_centre
FROM applications a JOIN batches b ON b.id = a.batch_id
JOIN student_accounts s ON s.id = a.account_id
WHERE a.deleted_at IS NULL AND b.centre_id IS DISTINCT FROM s.centre_id;

-- The panel users and their roles (ADMIN became Super Admin, VIEWER became Viewer).
SELECT u.username, u.email, r.name AS role, u.all_centres, u.is_active
FROM panel_users u JOIN roles r ON r.id = u.role_id WHERE u.deleted_at IS NULL ORDER BY r.name, u.username;

-- The audit record of the script.
SELECT created_at, action, details FROM audit_logs WHERE action = 'edp.centres.assign' ORDER BY created_at DESC LIMIT 5;
```

The Sarthi UPDATE messages are delivered by the backend's outbox worker once the Sarthi link is on
(`SARTHI_LINK_ENABLED=true`). You can follow them in the panel under Settings → Sarthi connection.

## 7. Start the application and smoke test

1. Start or restart the backend (`npm start` or your process manager).
2. Log in to the panel with an admin account. You can now log in with an e-mail address or a username.
3. Check that Overview → Students by centre shows the students under SMG-01.
4. Open the student registration page and check that the Centre dropdown lists the active centres.

## Rollback

If anything fails in step 3 or step 5:

1. Stop the backend.
2. Restore the backup from step 1:
   `pg_restore -h <DB_HOST> -U <DB_USER> -d <DB_NAME> --clean --if-exists <file>.dump`
3. Deploy the previous release.

The script in step 5 runs in one transaction: if it fails, it has changed nothing, and you can run it again once the
cause is fixed.
