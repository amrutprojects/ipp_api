# Super Admin, dynamic roles and centre-wise data (branch `feature/super-admin-rbac`)

What the PRD "Super Admin, Dynamic RBAC, User Management & Center-Based Data Isolation" becomes in this code, with the
decisions taken with the product owner (9 Dec 2026). Sarthi's side (`sarthi_api`, `sarthi_admin`) follows after this.

## Decisions

| # | Point | Decision |
|---|---|---|
| 1 | Existing students | **Every** registered student (account, draft, submitted) belongs to centre **SMG-01**; the form's Center Name becomes SMG-01 too |
| 2 | Roles per user | One role per user |
| 3 | Fixed roles | Only **Super Admin** (all permissions, all centres, cannot be edited or deleted). Every other role is made in the panel. No Auditor role |
| 4 | Today's users | ADMIN → Super Admin. VIEWER → role "Viewer" (every view and export permission), all centres |
| 5 | Batches | Stay one district each. A batch belongs to a centre; its students are of that centre; the centre is of the batch's district |
| 6 | Settings | Batch size, support, welcome, help, rejection: **per centre only** (no default). Until a centre saves one, the code's defaults apply to it |
| 7 | Technologies | The technology names stay a master (Dropdown lists → TECHNOLOGY). **Which technologies a centre offers** is set per centre, by that centre's users. The form offers the technologies of the centre the student chose |
| 8 | Dashboard | "Auditor Dashboard" → "Dashboard". Approval stage names (Sent back to the Auditor, …) stay: they are workflow stages and part of the Sarthi contract |
| 9 | Users and roles | Managed by Super Admin only (never grantable), so nobody can change their own access |
| 10 | Student registration | The student **chooses a centre at sign-up** (every active centre is listed). It is stored on the account, pre-fills the form's Center Name, and decides the technologies offered, the Welcome / Support / Help texts and which panel users see the student |
| 11 | Before a centre is known | Login and Register show the Help details of **every centre** (centres with the same details listed once, under all their names) |
| 12 | Student flow | Otherwise unchanged: OTP sign-up, login, the three form steps, documents, submit, password reset, resubmission after a return |

## Data model (migration `0017_roles_and_centres.sql`)

- `roles` (id, name, description, is_super, is_active, timestamps, deleted_at). One row with `is_super`, made by the migration.
- `role_permissions` (role_id, permission). The permission keys are the catalogue in `src/program/permissions.ts`; a key that
  is no longer in the catalogue is ignored.
- `panel_users`: `role_id` (replaces `role`), `username` (unique), `mobile`, `all_centres` (a user of every centre, e.g. head
  office reporting).
- `user_permissions` (user_id, permission, allowed): grants and denials of one user. **A denial wins over the role.**
- `panel_user_centres` (user_id, centre_id).
- `student_accounts.centre_id`: the student's centre, the one the access checks use. It follows the form's Center Name when the
  student or the panel saves it; the migration sets SMG-01.
- `centre_settings` (centre_id, key, value, updated_at, updated_by): replaces `settings` rows batch/support/welcome/help/rejection
  and `districts.batch_size`. The migration copies today's values to every centre.
- `centre_technologies` (centre_id, option_id): replaces `district_technologies`; the migration copies each district's list to
  its centres.

## Permissions (`module.action`)

| Module | Keys | Centre-wise |
|---|---|---|
| Dashboard | `dashboard.view` | yes |
| Students | `students.view`, `students.export`, `students.delete` (trash, restore), `students.edit` (form, documents) | yes |
| Documents | `documents.view` (view, download, ZIP), `documents.verify` | yes |
| Approval | `approval.approve`, `approval.return` | yes |
| Follow-ups | `followups.view`, `followups.create` | yes |
| Batches | `batches.view`, `batches.create`, `batches.edit` (details, add students), `batches.run` (start, end), `batches.export` | yes |
| Batch changes | `batch_changes.manage` (clear history, change batch) | yes |
| Settings | `settings.view`, `settings.edit` | yes (per centre) |
| Technologies | `technologies.view`, `technologies.edit` | yes (per centre) |
| Masters | `masters.view`, `masters.edit` (dropdown lists, documents, form fields, states, districts, talukas) | no |
| Centres | `centres.view`, `centres.edit` | no |
| Sarthi connection | `link.view`, `link.manage` | no |
| CMS | `cms.view`, `cms.edit` | no |
| Activity log | `activity.view` | no |
| Users, roles | Super Admin only | – |

Look-ups the pages need (centres of the user, dropdown lists, documents, form fields) stay readable by every signed-in panel
user; changing them needs the permission.

## Enforcement

- `Api` spec: `auth: 'panel'` plus `can: '<key>'`; `auth: 'super'` for users and roles. `requirePanel` loads the role, the
  permissions (role ∪ grants − denials; everything for Super Admin; nothing while the role is switched off) and the centres
  (null = all) on every request.
- A student, batch or file of another centre is **404**, as if it did not exist. Lists, counts, filters, dashboard and exports
  read only the user's centres. A student without a centre is seen by users of all centres only.
- `GET /manage/me` gives the permissions and centres; the portal shows menus, pages and buttons by them.

## Migration of the live data (`npm run centres:assign -- --centre SMG-01 [--dry-run | --yes]`)

Idempotent, one transaction: every student without a centre → the given centre (account, and the form's Center Name);
students that already have a centre are kept and listed; a summary (total, assigned, already assigned, kept, failed, per
centre). Students already in Sarthi get an UPDATE message so Sarthi learns the centre.

## Student portal

- `POST /auth/register` requires `centre_id` (an active centre; otherwise 422 on `centre_id`). Signing up again before verifying
  may change it.
- `GET /options`: `centre_technologies` (centre id → technology codes; a centre without a selection offers all), the code
  defaults `support` / `welcome` / `help`, and `centre_settings` (centre id → its own `support` / `welcome` / `help`).
- The portal uses the texts of the student's centre (the form's Center Name, else the account's), else the defaults
  (`src/centreTexts.ts`). Changing the Center Name in the form clears a technology the new centre does not offer.
- The password-reset and form-returned e-mails use the support contact of the student's centre.

## Panel endpoints added or changed

| Endpoint | Access |
|---|---|
| `POST /manage/auth/login` (`{login, password}`, login = e-mail or username), `GET /manage/me` | signed in |
| `/manage/users` (list with search / role / status filters, add, get, edit, delete, status), `PUT /manage/users/:id/password` | Super Admin |
| `GET /manage/permissions`, `/manage/roles` (list, add, get, edit, delete; 409 `ROLE_IN_USE` while it has users) | Super Admin |
| `GET /manage/overview` (centres, users, roles, students per centre, recent activity) | Super Admin |
| `GET /manage/activity` (paged; a centre user sees the actions of users of their centres and their own) | `activity.view` |
| `GET/PUT /manage/centres/:centreId/settings/{batch,support,welcome,help,rejection}` | `settings.view` / `settings.edit`, own centres |
| `GET /manage/settings/batch-sizes` (each of the user's centres with its batch size) | `batches.create`, `batches.edit` or `settings.view` |
| `GET /manage/technologies/centres`, `PUT /manage/technologies/centres/:centreId` | `technologies.view` / `technologies.edit`, own centres |

## Panel pages

Overview, Users (+ Add / Edit user with role, centres and per-user grants / denials), Roles (permission matrix by module ×
action) for the Super Admin; Activity; Settings with a centre selector; Masters → Technologies by centre. Menus, pages and
buttons follow the permissions; `/manage/home` opens the first page the user may see.
