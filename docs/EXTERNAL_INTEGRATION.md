# External Integration (automatic sign-in to LMS Lite)

The Super Admin keeps, against a panel user, the external applications that user opens from the panel's top bar with one
click, signed in without typing their credentials there. The first such application is **LMS Lite**, through its existing
Staff Sign-in Link API (`POST /api/auth/login-link`). IPP is only the caller: LMS Lite is not changed.

## What was decided (2026-12-17)

| Point | Decision |
|---|---|
| LMS Lite's five settings (`STAFF_LOGIN_LINK_URL`, `STAFF_LOGIN_LINK_TTL_SECONDS`, `LOGIN_LINK_RATE_PER_MIN`, `LOGIN_LINK_RATE_PER_HOUR`, `LOGIN_LINK_USE_RATE_PER_MIN`) | Kept in LMS Lite (its own settings and Super Admin). IPP has no screen and stores no row for them. |
| Staff users | Panel users (`panel_users`): any role, the Super Admin and the officers too. Students are `student_accounts`, never offered. |
| Password at rest | AES-256-GCM with the Aadhaar data key `AADHAAR_DATA_KEY` (`src/lib/secrets.ts`): no new key to deploy. |
| Who manages it | The Super Admin only, like Users and Roles: never a permission, since it holds other people's credentials. |
| Login history | No new table. Every click is one `audit_logs` row, `login` or `failed`. LMS Lite records its own sign-ins. |
| How LMS opens | In a new tab; IPP stays open. |

## Data

Migration `0029_external_integrations.sql` adds one table, `external_integrations` (no other table is changed):

| Column | |
|---|---|
| `panel_user_id` | The staff member (panel user). Deleting the row of the panel user deletes theirs. |
| `application_name` | The button's label, 2 to 60 characters; once per user, in any case. |
| `application_url` | The application's `https://` address, without `?`, `#` or a slash at the end. For LMS Lite: `https://lms.sarthi.coeptech.ac.in`. |
| `external_username` | The staff member's e-mail in the application, lower case. |
| `password_encrypted` | Their password there: `iv(12) | tag(16) | ciphertext`. Never sent to the browser, never logged. |
| `is_active` | Only active ones are shown to the user and may be opened. |
| `created_by`, `updated_by`, `created_at`, `updated_at` | Who saved it and when. |

Deleting an integration deletes the row, and the saved password with it. A panel user deleted later (soft delete) keeps
their rows; the list marks them "user deleted" for the Super Admin to delete. A deleted user cannot sign in, so they are
never used.

## Endpoints

Super Admin (`auth: 'super'`):

- `GET /manage/integrations` (`search`, `user_id`, `status`), `GET /manage/integrations/:id`
- `POST /manage/integrations`: `{ panel_user_id, application_name, application_url, external_username, password, is_active? }`
  (409 `INTEGRATION_EXISTS`: that user already has one of that name)
- `PATCH /manage/integrations/:id`: any of those fields; a password left out keeps the saved one
- `PATCH /manage/integrations/:id/status`: `{ is_active }`
- `DELETE /manage/integrations/:id`

The answers carry `has_password: true`, never the password.

Any signed-in panel user (`auth: 'panel'`):

- `GET /manage/me/apps`: their own active applications, `{ id, name }[]`
- `POST /manage/me/apps/:id/open`: returns `{ url, expires_at, expires_in_seconds }`; the portal sends the new tab there.

## The click

1. The portal opens an empty tab at once (so no pop-up blocker stops it) and calls `POST /manage/me/apps/:id/open`.
2. IPP's API checks the application is the user's own and active (else 404), and IPP's own click limit: at most 10 a
   minute and 60 an hour per user, in memory (else 429 `APP_RATE_LIMITED`).
3. It opens the saved password and sends `{ email, password, source: "IPP" }` to `<application_url>/api/auth/login-link`,
   over https, from the server, with a 10 s timeout and no redirects followed (`src/services/login-link.ts`). For LMS
   Lite that is `https://lms.sarthi.coeptech.ac.in/api/auth/login-link` (confirmed by the user, 2026-12-17). If the
   full API address was saved as the application URL, it is called as it is, never with the path twice.
4. It accepts a link only if it is `https://` on the application's own host; anything else is refused (502).
5. The portal sends the new tab to the link. LMS Lite checks the one-time token and signs the user in. An expired or
   already-used link is LMS Lite's own page.

What the user sees when it fails (never a 401, which would sign them out of IPP):

| LMS Lite answers | IPP answers | Message |
|---|---|---|
| 400 | 409 `APP_DETAILS_INCOMPLETE` | Your LMS sign-in details are incomplete. Ask the Super Admin to check them. |
| 401 | 409 `APP_LOGIN_FAILED` | The LMS email or password saved for you is not right. Ask the Super Admin to update it. |
| 403 | 409 `APP_ACCOUNT_INACTIVE` | Your LMS account is inactive. Contact the LMS administrator. |
| 429 (or IPP's own limit) | 429 `APP_RATE_LIMITED` | Too many sign-in attempts. Please try again in a minute. |
| 5xx, no answer, timeout | 502 `APP_UNREACHABLE` | LMS is not reachable right now. Please try again later. |
| 200 without a usable link | 502 `APP_UNREACHABLE` | LMS did not send a sign-in link. Please try again later. |

## Audit log

`resource = 'external_integration'`, `resource_id` = the integration. Never the password, the token, the link or the user's
e-mail in the application.

| Action | Actor | Details |
|---|---|---|
| `edp.integration.create` | Super Admin | `user_id, application, host, is_active` |
| `edp.integration.update` | Super Admin | `user_id, application, host, fields` (names of the fields that really changed, a new password always; never values) |
| `edp.integration.status` | Super Admin | `user_id, application, is_active` |
| `edp.integration.delete` | Super Admin | `user_id, application` |
| `edp.integration.link` | the staff member | `application, source: "IPP", host, origin, status: "login"` |
| `edp.integration.link_failed` | the staff member | the same, `status: "failed"`, `reason`, `app_status` |

The row's `ip` and `user_agent` record where the click came from.

## Deploy

- Run migration 0029 (a new, empty table; nothing else changes). No new environment variable.
- LMS Lite must be reachable from the IPP server over https, and its CORS stays closed to browsers: the call is server to
  server.
