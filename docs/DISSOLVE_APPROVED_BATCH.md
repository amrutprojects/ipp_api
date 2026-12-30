# Dissolve approved batch

The Centre Auditor dissolves a batch the officers have final approved, before it starts. The batch and everything recorded
about it are **permanently deleted**, and its students wait for a batch again. **The whole officer history of those students
goes too, from every batch they were ever in**: each approval, rejection and reason.

This is not **Dissolve batch** (`POST /manage/batches/:id/dissolve`, `batch-removals.service.ts`). That one is for a batch
whose students were all sent back to the Auditor, asks a reason and keeps its records. The two share no code, text or record.

| | |
| --- | --- |
| Endpoint | `POST /manage/batches/:id/dissolve-approved`, body `{ email, password }` (`email` takes the username too) |
| API | `src/modules/panel/approved-dissolve.*.ts`, `src/db/append-only.ts` |
| Portal | `src/pages/manage/ApprovedDissolve.tsx`, on the batch page beside Start batch |
| Migration | none |
| Settings | `DISSOLVE_APPROVED_BATCH` (API), `VITE_DISSOLVE_APPROVED_BATCH` (portal); both off by default |
| Permission | `batches.remove` ("Remove students and dissolve"), at the user's own centres only; never the Super Admin (403) |

**It cannot be undone, and no record of it is kept** (who, when, why): the user was told both and decided so. After it, only a
database backup shows that the batch existed, or what the officers decided on its students before. The user was told that these
earlier rejections and reasons are lost for good, was offered hiding them instead, and chose deletion (December 2026).

## Switching it on and off

| Setting | Where | Read |
| --- | --- | --- |
| `DISSOLVE_APPROVED_BATCH` | the API's `.env` | when the API starts: **restart it** after a change |
| `VITE_DISSOLVE_APPROVED_BATCH` | the portal's build settings | at build time: **build and publish the portal again**, a restart is not enough |

Only `true` and `1` (exactly) switch it on. Not set, empty or anything else is off. Set both to the same value.

| API | Portal | What happens |
| --- | --- | --- |
| on | on | the button is there and works |
| off | off | no button; the endpoint answers 404 |
| off | on | the button is there; confirming deletes nothing and says "Dissolve approved batch is switched off, so nothing was deleted." |
| on | off | no button for anyone; the endpoint still works for who may use it, with their login details |

Off in the API, the endpoint is 404 to whoever calls it, before the sign-in is even looked at. **The API's setting is the one
that protects the data**; the portal's only hides the button. What was dissolved while it was on does not come back. The other
Dissolve batch does not depend on either setting.

## When it is allowed

- the batch has not started, and has no row in `batch_runs`;
- it has a student, and **every** student in it is final approved (`approval_stage = 'APPROVED'`);
- the e-mail or username and the password are those of the signed-in user (tries are limited, as at sign-in).

Otherwise nothing changes: 409 with the reason, 422 at the password field, 404 for a batch of another centre.

## What happens to the students

`batch_id` becomes empty and `approval_stage` becomes `BATCH` ("Approved: waiting for a batch"), with a new
`stage_updated_at`. The form, registration ID, documents, document checks, edits, follow-ups and the Auditor's approval
(`approved_at`, `approved_by`, its latest event and its audit rows) stay. In a new batch they go through DO, COEP and HO again,
as first approvals: **no level asks a second-approval reason**, whatever was decided in earlier batches. A new rejection there
asks for one again, as always.

## What is deleted

The rows of this batch, and the officer history of the students in it at that moment. They are chosen first and then deleted by
their keys. If the number deleted differs, all is undone.

| Table | Rows |
| --- | --- |
| `batches` | the batch |
| `approval_events` | **all** events of its students, from every batch, cleared ones too, except one (below) |
| `history_clears` | a Clear History of these students that cleared nothing but deleted events, and that no return refers to |
| `batch_transfers` | moves from, to or originally of this batch |
| `batch_removals` | its records of removed students |
| `panel_notifications` | its notifications; `panel_notification_reads` go with them |
| `link_outbox`, `link_inbound` | what the old link with Sarthi sent about it and received for its students while they were in it |
| `audit_logs` | the batch made, changed, approved as a whole, students added and removed; moves from or to it; the officers' decisions on its students **in every batch** |

One audit row can cover several students: `officer.application.approve_many`, and `officer.batch.approve` of an earlier batch. It
is deleted only when all its students are of this batch; otherwise this batch's students are taken out of `applicationIds` and
`approved` is set to the number left.

### The one event that stays

Each student keeps their latest `AUDITOR → BATCH` approval ("Approved: waiting for a batch"), unchanged, with its reason if it
has one. A student without one (imported, or older data) keeps the Auditor's approvals there are; the officers' events and the
sending to them go.

### Not touched: other batches and other students

- Earlier batches keep their own rows: `batches`, their notifications, their `batch_removals` (the records of Dissolve batch and
  Remove, with their reasons), the `batch_transfers` between other batches, and their link messages.
- Students who are not in the batch now keep everything, also those who left it earlier, or who shared an earlier batch with its
  students. Only the transfer and removal rows that name this batch go.

### Kept, though it may touch the batch

- `edp.application.history_clear` and `edp.application.approve` audit rows: the Auditor's, about the form.
- The `moved` count of an `officer.chain` audit row: it names no forms.
- A `history_clears` row that also cleared the event that is kept or a return to the candidate, with its first count.
- `link_inbound` rows from before this batch: ids of old Sarthi messages, with the action and time but no reason. No screen shows them.
- A reason typed for the Auditor's kept approval, or for a removal from an earlier batch, even if it mentions a rejection.
- The server's own log files and the database backups.

## The append-only triggers

`approval_events`, `audit_logs`, `history_clears`, `batch_transfers` and `batch_removals` refuse changes. In the one
transaction, after every check, `withoutRules` (`src/db/append-only.ts`) locks the tables that lose rows, switches off only
their append-only trigger, runs only the planned statements and switches it on again. An error or a crash leaves them on.

- The locks are asked for without waiting and tried again for 5 seconds; then 409 with nothing changed.
- **The API's database user must own these tables**, as for the approval date edit. If it does not, the request fails (500)
  and nothing is changed.

To check that every trigger is on (`tgenabled` = `O`):

```sql
SELECT tgrelid::regclass, tgname, tgenabled FROM pg_trigger
 WHERE NOT tgisinternal AND tgname LIKE '%append_only%' ORDER BY 1;
```
