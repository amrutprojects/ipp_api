# Runbook: officers' approval in IPP (go-live)

This release moves the officers' approval chain (Divisional Officer, COEP, Head Office / Super Admin) from Sarthi into IPP. It
also adds the approval-chain switches, the Auditor's notification bell, and forms filled at the centre. See
`docs/OFFICER_APPROVALS.md` for the contract.

**What happens to the live data.** Migrations `0018` and `0019` only add things:
- new tables: `panel_user_districts`, `panel_notifications`, `panel_notification_reads`;
- two settings rows: `officer_chain` and `self_registration`. Both start with today's behaviour: every level is on and
  students can still register.
- three roles: Divisional Officer, COEP, Head Officer;
- `students.create` for the roles that already have `students.edit`.

No existing column changes, and no existing row is changed or deleted. Every form keeps its stage and its whole history,
including the decisions officers made in Sarthi.

## Updating a live database that already has this release (migration 0026)

The live database already has migrations up to `0025_centre_technology_ticked.sql`. The update that tells the centre of
every officer decision (docs/OFFICER_APPROVALS.md, "The Auditor's notifications") adds
`0026_centre_notifications.sql`. **It must run before the new API starts**: the API refuses to start while a migration is
pending.

What 0026 changes: only the rules of `panel_notifications`. Its `kind` may now also be `OFFICER_APPROVED` and
`OFFICER_REJECTED`, and its unique index becomes one row per kind, batch, day and deciding role (it was per kind, batch and
day). No row is added, changed or deleted; every existing row fits the new rules. It runs in a transaction and can run again.

1. Check that the live database is where you expect: `SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 1;` gives
   `0025_centre_technology_ticked.sql`.
2. Build the new API, then run `npm run db:migrate:prod`: it reports `0026_centre_notifications.sql`.
3. Start the new API at once, and deploy the portal with it. Between steps 2 and 3 the old API cannot store a final
   approval (its notification no longer matches the index): the officer gets an error, nothing is saved, and it can be
   approved again once the new API runs. Keep that gap to seconds.
4. Undo, if ever needed: stop the API; delete the notifications of the new kinds
   (`DELETE FROM panel_notifications WHERE kind <> 'FINAL_APPROVED';`, which removes only those bell messages); put back
   the check and the index of migration 0018 (the old index cannot come back while a batch has two final approval rows of
   one day from different levels: merge those first); delete the 0026 row of `schema_migrations`; start the previous API.

## Migration 0027: Remove from batch, Dissolve batch

`0027_batch_removals.sql` comes with the release that lets the Centre Auditor take students sent back to them out of a batch
that has not started, or dissolve the whole batch, each with a reason; a batch then starts with the students it has once
every one of them is final approved (the batch size counts only when the batch is made). It runs with 0026, by the same
`npm run db:migrate:prod`, before the new API starts.

What 0027 changes:
- a new, empty table `batch_removals` (one row per student taken out: batch, student, REMOVE or DISSOLVE, reason, who,
  when; append-only);
- one row in `role_permissions` per role that has `batches.edit`: the new permission `batches.remove` ("Batches: Remove
  students and dissolve"). On live that is the Centre Auditor alone (checked on the 2026-12-12 export).
No other row is added, changed or deleted. Nothing is removed or dissolved until a Centre Auditor does it; the Super Admin
never can (403). The records table is hidden until the Super Admin switches it on (Settings → Removed students and dissolved
batches; `settings` key `batch_removals`); the records are kept either way.

Undo, if ever needed (only before anyone used it): stop the API; `DELETE FROM role_permissions WHERE permission =
'batches.remove';`, `DROP TABLE batch_removals;`, `DELETE FROM settings WHERE key = 'batch_removals';`; delete the 0027 row of
`schema_migrations`; start the previous API. Once students were removed or a batch dissolved, keep the table: it is the
record of what was done (a dissolved batch has `batches.deleted_at` set and its students `batch_id` NULL).

**Dissolve approved batch** is another feature with the same permission and no migration: it permanently deletes a final
approved batch that has not started, with its own rows in this table and the whole officer history of its students (from earlier
batches too), and keeps no record of it. See
`docs/DISSOLVE_APPROVED_BATCH.md`; the API's database user must own the tables. It is off until `DISSOLVE_APPROVED_BATCH=true` (API)
and `VITE_DISSOLVE_APPROVED_BATCH=true` (portal build) are set.

## Before (do these first, in this order)

1. **Freeze Sarthi decisions.** Tell the officers to stop deciding in Sarthi from the agreed time.
2. **Empty both queues:**
   - In Sarthi: IPP link → outbox, with no PENDING or FAILED decisions left. Every decision Sarthi made must have reached
     IPP.
   - In IPP: `SELECT status, count(*) FROM link_outbox GROUP BY 1;` should show no PENDING rows.
3. **Back up the live IPP database:**
   ```
   pg_dump -Fc -f ipp_before_officers_$(date +%Y%m%d_%H%M).dump <live db>
   ```
   Keep the file until the release has been accepted.
4. **Record the stage counts** so you can compare after:
   ```sql
   SELECT coalesce(approval_stage, 'AUDITOR') AS stage, count(*) FROM applications
   WHERE batch_id IS NOT NULL AND deleted_at IS NULL GROUP BY 1 ORDER BY 1;
   SELECT count(*) FROM approval_events;
   ```

## Deploy (API and portal together)

1. Deploy `ipp_api` from branch `feature/officer-approvals`.
2. The link to Sarthi is removed from the code: old `SARTHI_LINK_*` / `SARTHI_API_URL` lines in the API's environment
   are ignored and can be deleted. Nothing is sent to Sarthi any more.
3. Run `npm run db:migrate`. On a database without the Super Admin release it reports `0017_roles_and_centres.sql` to
   `0020_registration_at_centre.sql`; with it, `0018` to `0020`. 0020 switches student self-registration off: students
   register at their centre, and the landing page and portal show no "Register" button.
   - Without the Super Admin release, also assign the students to their centre now
     (`npm run centres:assign:prod -- --centre SMG-01`: docs/RUNBOOK_CENTRE_ASSIGNMENT.md). On the 9 Dec dump this gave
     539 students SMG-01 (1 stays at Scope) and set the centre on 526 forms.
4. Deploy `ipp_front` from branch `feature/officer-approvals`, at the same time as the API.

## Create the officers' logins

As Super Admin, create the DO, COEP and HO logins under **Users**: Manage → Users → Add user, pick the role and, for a
Divisional Officer, the districts.

Then, as Super Admin, open **Approvals → Officers**. "Districts without an officer" should be empty.

## After go-live (Super Admin)

1. **Centre login.** The live database has neither a centre role nor a centre user (its only panel user becomes Super
   Admin). Only a centre login fills in students' forms and receives the "approved" notifications of its batches.
   - Manage → Roles → Add role, e.g. "Centre Auditor", with at least: `dashboard.view`, `students.view`,
     `students.create` (New student), `students.edit`, `documents.view`, `documents.verify`, `approval.approve`,
     `batches.view`, `batches.create` (a batch is made with exactly the centre's batch size of students), `batches.edit`
     ("Edit and add students": "Add candidates" may fill a batch's free places, never required), `batches.remove` ("Remove
     students and dissolve": take students sent back to the Auditor out of a batch before it starts, or dissolve the whole
     batch, with a reason; never the Super Admin), `batches.size` ("Set the batch
     size": its own centre's batch size under Settings, none of the centre's other settings), `technologies.view` and
     `technologies.edit` ("Technologies of a centre": the centre's own technologies, and Add technology).
     Without `followups.view` the centre sees no follow-ups; `batches.run` (start and end a batch) stays with the
     Super Admin unless the centres should start their own batches.
   - **Final approved candidates: View** (`final_approved.view`) decides whether this login sees the final approval:
     the "Final approved" stage, filter and counts, the last step of the history, and the bell. Without it a final
     approved student shows as still with the last level that is on ("With Head Office", or "With COEP" while Head Office
     approval is off).
     Migration 0022 gives it to every role there is; a role made afterwards has it only if ticked.
   - **Technologies are centre-wise** (migrations 0021, 0024): every technology of the live database is SMG-01's. Each
     centre's own login adds its technologies (Masters → Technologies → Add technology); the Super Admin adds one with
     "Add technology" under the Technology list, choosing the centre first (the list shows each technology's centres). Two centres may each have a technology of the same name
     (each with its own code); one centre never has two of the same name. Another centre offers none until its login adds
     some; its students cannot be given a technology, nor its batches one, until then.
   - Manage → Users → Add user with that role and centre SMG-01.
2. **Landing texts.** Manage → CMS: the saved texts still speak of registering online. Change them to registering at the
   centre:
   - the hero and "portal" texts ("Registration, document upload and application tracking are handled through the
     official candidate portal", "Register, upload your documents and track your application on the official portal");
   - the "Online Registration" feature ("Candidates register through the official portal");
   - the call to action "Start your registration and upload your documents on the official portal";
   - the documents section ("You will upload them through the official registration portal");
   - the FAQ "Where can I register?", whose answer is "Register on the official portal: {register_url}".

   The "Register Now" and "Login" buttons need no change: they are hidden while self-registration is off, and students
   cannot log in then (the portal's login page says to contact the centre). The FAQs whose answer has {register_url} or
   {login_url} ("Where can I register?", "How can I access my account?") are left off the page until it opens again.

## Check (as each role)

- **Super Admin:**
  - the Approvals dashboard figures match Sarthi's dashboard;
  - the stage counts match step 4 of "Before";
  - `approval_events` has as many rows as before.
- **Divisional Officer:** sees only their districts' forms and can approve one. Undo by rejecting it back if needed. The
  history shows both.
- **COEP / Head Officer:** sees forms only from their own level onwards.
- **Centre Auditor:** the bell shows once a form of their batch gets the final approval.
- **Centre Auditor with `students.create`:** Students → "+ New student" fills a form end to end.

## Optional switches (Super Admin)

- **Approvals → Officers → Approval chain:** switch the Divisional Officer, COEP or Head Office level off. Forms waiting at
  that level move to the next level, recorded as MOVE events in the history. The Auditor and the final level cannot be
  skipped.
- **Settings → Student self-registration:** off means students register only at the centre. Students already registered
  can still sign in.

## Rollback

- **Code:** redeploy the previous API and portal builds, and set `SARTHI_LINK_ENABLED` back to `true` there. Sarthi takes
  over again.
- **Data:** the new tables and settings can stay; the old code never reads them.
- **Decisions already taken in IPP:** they are in `applications` and `approval_events`, but Sarthi does not know about them.
  They have to be repeated in Sarthi by hand, or restore the backup from "Before" step 3. Restoring loses
  everything done after the backup, so decide before any decision is taken in IPP.
