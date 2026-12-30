# Dissolve approved batch

The Centre Auditor dissolves a batch the officers have final approved, before it starts. The batch and everything recorded
about it are **permanently deleted**, and its students wait for a batch again.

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
database backup shows that the batch existed.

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
(`approved_at`, `approved_by`, its event and audit row) stay. In a new batch they go through DO, COEP and HO again, as first
approvals: no second-approval reason is asked, unless a level had acted on them in an earlier batch, whose history is kept.

## What is deleted

Only rows of this batch, chosen first and then deleted by their keys. If the number deleted differs, all is undone.

| Table | Rows |
| --- | --- |
| `batches` | the batch |
| `approval_events` | its students' events during their stay in it (below) |
| `history_clears` | a Clear History that cleared nothing but those events, and that no return refers to |
| `batch_transfers` | moves from, to or originally of this batch |
| `batch_removals` | its records of removed students |
| `panel_notifications` | its notifications; `panel_notification_reads` go with them |
| `link_outbox`, `link_inbound` | what the old link with Sarthi sent about it and received for its students during their stay |
| `audit_logs` | the batch made, changed, approved as a whole, students added and removed; moves from or to it; the officers' decisions on its students during their stay |

One `officer.application.approve_many` audit row can cover several batches. It is deleted only when all its students are of
this batch; otherwise this batch's students are taken out of `applicationIds` and `approved` is set to the number left.

Students who left the batch earlier keep their form, stage, present batch and events; only the transfer and removal rows that
name this batch go.

### Which events belong to the batch

`approval_events` and the officers' audit rows name no batch, so each student's present stay is worked out (`staysOf`), from
the latest of:

1. their last `AUDITOR → BATCH` approval, which is kept: what came after it goes, from their being put in the batch;
2. their last move **into** this batch (Change Batch): from the Auditor's next sending on. What the batch before had stays.

With neither recorded (a form imported from the old system): if no transfer or removal shows the student in another batch,
the officers' events go and the Auditor's stay. Otherwise it cannot be told, and **nothing** of their events is deleted.

### Kept, though it may touch the batch

- `edp.application.history_clear` and `edp.application.approve` audit rows: the Auditor's, about the form.
- The `moved` count of an `officer.chain` audit row: it names no forms.
- A `history_clears` row that also cleared an event that is kept, with its first count.
- What happened to a student in an earlier stay in the same batch, before they were removed or moved out and came back.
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
