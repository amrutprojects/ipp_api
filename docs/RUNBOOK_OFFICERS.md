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
2. Set `SARTHI_LINK_ENABLED=false` in the API's environment. While it is `true`, IPP refuses officer decisions with
   409 `DECIDED_IN_SARTHI`, because Sarthi still owns them.
3. Run `npm run db:migrate`. On a database without the Super Admin release it reports `0017_roles_and_centres.sql` to
   `0020_registration_at_centre.sql`; with it, `0018` to `0020`. 0020 switches student self-registration off: students
   register at their centre, and the landing page and portal show no "Register" button.
   - Without the Super Admin release, also assign the students to their centre now
     (`npm run centres:assign:prod -- --centre SMG-01`: docs/RUNBOOK_CENTRE_ASSIGNMENT.md). On the 9 Dec dump this gave
     539 students SMG-01 (1 stays at Scope) and set the centre on 526 forms.
4. Deploy `ipp_front` from branch `feature/officer-approvals`, at the same time as the API.

## Bring the officers over

Choose one of the two options.

**A. Import from Sarthi.** Sarthi is only read. Officers keep their passwords, because both systems use bcrypt.
1. Set `SARTHI_DB_HOST`, `SARTHI_DB_PORT`, `SARTHI_DB_USER`, `SARTHI_DB_PASSWORD`, `SARTHI_DB_NAME` and `SARTHI_DB_SSL`. A
   read-only user is enough.
2. Do a dry run, which changes nothing:
   ```
   npm run officers:import
   ```
   Read the list it prints:
   - `SKIPPED` means the e-mail already exists in IPP.
   - `NOT FOUND` means a district could not be matched by code or name.
3. Write it:
   ```
   npm run officers:import -- --yes
   ```
   - Officers of more than one level get one combined role, for example "Divisional Officer + COEP".
   - Everyone gets every centre.
   - The Head Office switch is copied from Sarthi.

**B. By hand.** Manage → Users → Add user: pick the role and, for a Divisional Officer, the districts.

Then, as Super Admin, open **Approvals → Officers**. "Districts without an officer" should be empty.

## After go-live (Super Admin)

1. **Centre login.** The live database has neither a centre role nor a centre user (its only panel user becomes Super
   Admin). Only a centre login fills in students' forms and receives the "approved" notifications of its batches.
   - Manage → Roles → Add role, e.g. "Centre Auditor", with at least: `dashboard.view`, `students.view`,
     `students.create` (New student), `students.edit`, `documents.view`, `documents.verify`, `approval.approve`,
     `approval.return`, `batches.view`, `batches.create`, `batches.edit` ("Edit and add students": a batch made with
     fewer students than the batch size starts only once "Add candidates" completes it), `technologies.view` and
     `technologies.edit` ("Technologies of a centre": the centre's own technologies, and Add technology).
     Without `followups.view` the centre sees no follow-ups; `batches.run` (start and end a batch) stays with the
     Super Admin unless the centres should start their own batches.
   - **Final approved candidates: View** (`final_approved.view`) decides whether this login sees the final approval:
     the "Final approved" stage, filter and counts, the last step of the history, and the bell. Without it a final
     approved student shows as still "With Head Office" (or "With Super Admin" while Head Office approval is off).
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

- **Code:** redeploy the previous API and portal builds, and set `SARTHI_LINK_ENABLED` back to `true`. Sarthi takes over
  again.
- **Data:** the new tables and settings can stay; the old code never reads them.
- **Decisions already taken in IPP:** they are in `applications` and `approval_events`, but Sarthi does not know about them.
  They have to be repeated in Sarthi by hand, or restore the backup from "Before" step 3. Restoring loses
  everything done after the backup, so decide before any decision is taken in IPP.
