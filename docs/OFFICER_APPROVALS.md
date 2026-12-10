# Officer approvals in IPP (Divisional Officer → COEP → Head Office / Super Admin)

The officers' approval chain that ran in Sarthi (`sarthi_api/docs/ipp-approvals.md`) runs in IPP itself. The rules, the
screens and the answers are Sarthi's, unchanged: an officer sees and does in IPP exactly what they saw and did in Sarthi. The
only difference: a decision is written straight to `applications.approval_stage` and `approval_events` in the same
transaction, with no link, queue or retry.

While `SARTHI_LINK_ENABLED` is on, the officers still decide in Sarthi and every decision here answers 409 `DECIDED_IN_SARTHI`:
the two never decide at the same time.

## Stages

`Stage = 'AUDITOR' | 'DIVISION' | 'COEP' | 'HEAD_OFFICE' | 'SUPER_ADMIN' | 'APPROVED'` (Sarthi's names). In the database:
`AUDITOR` = `approval_stage` NULL (a form in a batch, sent back to the Auditor), `SUPER_ADMIN` = `ADMIN`; the others are the same.
`stageLabel`: With IPP Auditor, With Divisional Officer, With COEP, With Head Office, With Super Admin, Final approved.

| Stage | Who | Approve → | Reject (reason required) → |
|---|---|---|---|
| `DIVISION` | permission `officer.division`, batches of the user's districts | `COEP` | `AUDITOR` |
| `COEP` | `officer.coep` | `HEAD_OFFICE`, or `SUPER_ADMIN` while Head Office approval is off | `DIVISION` |
| `HEAD_OFFICE` | `officer.head_office`, while Head Office approval is on | `APPROVED` | `COEP` |
| `SUPER_ADMIN` | the Super Admin, while Head Office approval is off | `APPROVED` | `COEP` |

- A reason (3–500 characters after trim) is required to reject, and to approve at a level that approved the form before (the
  events of that level not cleared): `reasonRequired`.
- The Super Admin sees everything and decides only at `SUPER_ADMIN`.
- `reached` (internal) = the highest level the form has reached: 1 DIVISION, 2 COEP, 3 HEAD_OFFICE / SUPER_ADMIN, 4 APPROVED,
  from its current stage and its approval events that are not cleared. 0 = nobody sees it.
- Who sees what: `officer.division` = forms of batches of the user's districts with `reached` ≥ 1; `officer.coep` = `reached` ≥ 2;
  `officer.head_office` = `reached` ≥ 3; the Super Admin and `officer.view` alone = every form with `reached` ≥ 1. More than one
  permission = all of what each allows. Anything else answers 404.
- Head Office approval: setting `head_office_approval` (default on). Changing it moves every form waiting at the other final
  stage, in the same transaction (event `MOVE`).

## Permissions (module `officer`, catalogue src/program/permissions.ts)

`officer.view` (the officer screens, read-only), `officer.division`, `officer.coep`, `officer.head_office`. Migration 0018 makes
the roles Divisional Officer, COEP and Head Officer (view + their level); the Super Admin can change them like any role.
A Divisional Officer's districts: `panel_user_districts` (Users page, Super Admin only).

## API (`/api/v1/manage/officer`, panel session)

Answers and shapes are those of Sarthi's `/api/v1/ipp-approvals` (`sarthi_admin/src/modules/ipp-approvals/types`):

| | Who | |
|---|---|---|
| `GET /summary` | an officer | `{ stages, districts, headOfficeEnabled, toDecide, sentBack, counts, views }` |
| `GET /dashboard?centreCode` | an officer | pipeline, batches, inTraining, courses, centres, open |
| `GET /applications` | an officer | `ApplicationRow[]` + meta; query `page, limit, search, view, stage, past, batchStatus, course, batchId, districtId, centreCode, sortBy=stageUpdatedAt\|name\|registrationId, sortOrder` |
| `GET /applications/:id` | an officer | `ApplicationDetail` |
| `GET /applications/:id/documents/:code` | an officer | the file |
| `POST /approve` | a level | `{ ids, reason? }` → `{ approved, skipped, applications }` |
| `POST /batches/:id/approve` | a level | `{ reason? }` → same |
| `POST /applications/:id/approve` | a level | `{ reason? }` → detail; 409 `NOT_YOURS_TO_DECIDE` |
| `POST /applications/:id/reject` | a level | `{ reason }` → detail |
| `GET /batches`, `GET /batches/:id` | an officer | `BatchRow` |
| `GET /districts`, `GET /centres` | an officer | for filters |
| `GET /head-office` | an officer | `{ enabled, updatedAt, updatedBy }` |
| `PUT /head-office` | Super Admin | `{ enabled }` → same + `moved` |
| `GET /officers` | Super Admin | `{ officers, withoutOfficer }` |
| `PUT /officers/:userId/districts` | Super Admin | `{ districtIds }` → the officer |

"An officer" = the Super Admin or anyone with a permission of module `officer`.

## Moving from Sarthi

`npm run officers:import` copies from Sarthi's database (read only) the officers (users with a role DIVISIONAL_OFFICER, COEP or
HEAD_OFFICER), their districts and the Head Office switch. Dry run by default; `--yes` writes. See docs/RUNBOOK_OFFICERS.md.

## Approval chain switches (added)

`settings.officer_chain` = `{ division, coep, head_office }`, all `true` by default. A level that is off is skipped in both
directions: an approval goes to the next level that is on, and a rejection goes to the previous level that is on, or to the
Auditor. The Auditor and the final level are never skipped: with `head_office` off, the Super Admin (stage `ADMIN`) gives the
final approval. New batches, and forms the Auditor approves again after a rejection, go to the first level that is on.

- `GET /manage/officer/chain` returns `{ division, coep, headOffice, updatedAt, updatedBy }`.
- `PUT /manage/officer/chain` (Super Admin) takes any of `{ division?, coep?, headOffice? }` and returns the same plus
  `moved`.
  - Forms waiting at a level switched off move, in the same transaction, to where an approval from that level would go now.
    The move is recorded as a `MOVE` event with the role "Super Admin".
  - Head Office ↔ Super Admin swap their waiting forms.
  - A level switched back on takes no form back.
- `GET`/`PUT /manage/officer/head-office` still work; they are the `headOffice` switch.
- `GET /manage/officer/summary` also has `chain` and `decidesHere`. `decidesHere` is `false` while the link to Sarthi is on.

## The Auditor's notifications (added)

When forms get the final approval, decided in IPP or received from Sarthi, the centre of the batch is told. There is one
notification per batch and day, its count grows during the day, and it becomes unread again when it does.

- `GET /manage/notifications?page&limit` (`batches.view`, the user's centres only) returns
  `{ id, kind: 'FINAL_APPROVED', title, body, batch: { id, code, name }, createdAt, read }[]`. `meta.unread` is the number
  of unread notifications.
- `POST /manage/notifications/read` with `{ ids? }` marks them read; no ids means all. It returns `{ unread }`.

## Forms filled at the centre (added)

Permission `students.create`. Migration 0019 gives it to the roles that already have `students.edit`.

- `POST /manage/applicants/new` with `{ first_name, middle_name?, last_name, email, mobile_number, centre_id? }`.
  - It makes a verified account with no known password; the student can set one later with "Forgot password".
  - The centre is the user's only centre, or `centre_id`, which must be one of the user's centres.
  - An e-mail or mobile number that is already registered gets 409 `STUDENT_EXISTS`.
- `/manage/applicants/:id/draft` (`GET`), `…/steps/:step` (`PUT`), `…/documents` (`POST`), `…/documents/:docType`
  (`DELETE`), `…/documents/:docType/file` (`GET`) and `…/submit` (`POST`) behave exactly like the student's own
  `/application…` endpoints. The form's centre is always the account's.
- `GET /manage/settings/registration` returns `{ open }`. `PUT` (Super Admin) changes it. When it is closed:
  - `POST /auth/register` gets 403 `REGISTRATION_CLOSED`;
  - `GET /options` returns `registration_open: false`.
