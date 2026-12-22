# Approval date edit (Super Admin)

A correction tool for the Super Admin: change the real date and time a batch was approved at an officer level (Divisional
Officer / COEP / Head Office). It changes the actual records, not a display override, and keeps everything that depends on
them in step — including the audit log — and it leaves no new audit trace of the edit itself. The TP Auditor line is not
editable: its "approval" is tied to the batch's creation, not an officer decision.

The whole feature is behind the env switch `APPROVAL_DATE_EDIT` (off by default). While it is off the routes are not mounted
(404) and the portal hides the page. The portal has its own build flag `VITE_APPROVAL_DATE_EDIT` that must match. Set **both**
to `true` (the only accepted truthy values are `true` and `1`) only while a correction is being made, then unset them again, so
the live data is never changed by accident. The portal flag is read at build time, so changing it needs a new portal build.

## What it changes

For the chosen batch and level, with the new date and time the Super Admin picks in IST:

- **`approval_events.created_at`** — the latest not-cleared `APPROVE` row of each student whose `from_stage` is the chosen
  level (one per student). All move to the one new instant.
- **`applications.stage_updated_at`** — synced, but only for the students where that edited event is the student's latest
  transition (its `seq` is the highest). The row's `updated_at` becomes the same date and
  time (the trigger of migration `0031`), so it does not show when the correction was made.
- **`audit_logs.created_at`** — the approve rows that recorded those approvals, shifted to the new time. A row is matched when
  its action is `officer.application.approve`, `officer.application.approve_many` or `officer.batch.approve`, it references the
  batch's applications (`resource_id` is an application id, or the batch id, or `details.applicationIds` overlaps the batch),
  and it has the **old** approval instant and the officer of that approval. The times are compared in the database at full
  precision (microseconds). When two levels have the same instant and officer, the first approval belongs to the first audit
  row, so another level's row is never moved. A student whose approval has no such row is listed on its own (section E): the
  dates still change, the audit log has nothing to move. **Shared rule:** an `approve_many` row that also
  covers applications of another batch is **left untouched** and listed on its own — it must never move another batch's record.
- **No new audit row** is written for the edit. The final-approval notifications (`panel_notifications`) are informational and
  left as they are.

## Time zone

All four columns are `timestamptz` (an absolute instant). The Super Admin types a wall-clock time in IST; it is turned into the
instant with `… AT TIME ZONE 'Asia/Kolkata'` and stored exactly like a normal approval. Everything is shown back in IST. The
server's session time zone is never relied on. (India has no DST, so IST is a fixed UTC+05:30.)

## Checks that refuse the change (reported per student)

- the new time is in the future;
- a student's history would fall out of order (the new time must stay between the event before and the event after it by `seq`);
- for the final approval (Head Office, or COEP / the Divisional Officer when the later levels were off), the batch's
  `started_at` is before the new time (a batch cannot start before its final approval);
- the chosen level is not fully approved yet (some student of the batch has no approval there).

## How the data may change (the triggers)

`approval_events` and `audit_logs` are append-only. Migration `0030_approval_date_edit.sql` relaxes their triggers to allow one
extra change: an `UPDATE` that changes **only** `created_at`, and only inside a transaction that sets the transaction-local flag
`app.allow_created_at_edit = 'on'`. The service (`src/modules/officer/approval-dates.service.ts`) is the only caller that sets
it, inside the apply transaction. Everything else stays append-only, and the other append-only tables (`application_edits`,
`history_clears`, `batch_transfers`) are untouched.

## API (all Super Admin only; 404 while the switch is off)

- `GET  /manage/officer/approval-dates/levels` — the editable levels and their names.
- `POST /manage/officer/approval-dates/preview` — read-only: exactly which rows would change (sections A–D), with counts, and
  the reasons it would be refused.
- `POST /manage/officer/approval-dates/apply` — re-computes the same set inside the transaction (never a stale preview) and
  applies it; `409` with the reasons per student if anything blocks it.
- `POST /manage/officer/approval-dates/preview.pdf` — the preview as a printable PDF.

Body for preview / apply / preview.pdf: `{ batchId, level: 'DIVISION' | 'COEP' | 'HEAD_OFFICE', at: 'YYYY-MM-DDTHH:MM' }` (the
time is IST).
