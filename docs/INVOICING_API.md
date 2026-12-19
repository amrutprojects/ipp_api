# Invoicing API: which batches have started and ended

One read-only endpoint for the invoicing system (SARTHI Invoicing). It asks, IPP answers; IPP never calls out. Nothing is
stored or changed: no migration, no audit row per call.

```
GET /api/v1/ipp/integrations/invoicing/batches
Authorization: Bearer <INVOICING_API_KEY>
```

| Query | Meaning |
|---|---|
| `started_from` | Optional, `YYYY-MM-DD`: only batches whose `start_date` is on or after that day. A batch started without a start date (possible before the start asked for dates) is then left out. Any other parameter: 422. |

## The answer

Every batch that was started and is not deleted, in the order they were started, all in one answer (`meta.total`).

| Field | Meaning |
|---|---|
| `id`, `code`, `name` | The batch. `id` never changes. |
| `status` | `SCHEDULED` (start date still to come), `ONGOING`, `END_DUE` (end date reached, not ended yet), `ENDED` |
| `program` | `{ code, name }` |
| `course` | `{ id, code, name }`: the batch's technology; `null` only for an old batch without one |
| `centre` | `{ id, code, name }` |
| `district` | `{ id, name }` |
| `size`, `students` | Places in the batch, and the number of students in it |
| `start_date`, `end_date` | Days, `YYYY-MM-DD`; `null` only for an old batch started without them |
| `started_at`, `ended_at` | When Start batch and End batch were pressed; `ended_at` is `null` until then |
| `updated_at` | Last change of the batch |

The ids stay the same when a centre or a course is renamed; code and name are as they are now.

**The end of a batch is in the same list.** An ended batch stays in it with the same `id`, `status: "ENDED"`, `ended_at` and the
real `end_date`. It is `ended_at` that says a batch has ended, never an end date gone by.

No data of a student or a panel user is in the answer, only the count of students.

## The key

`INVOICING_API_KEY` in the settings file, at least 32 characters:

```
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

It opens this endpoint only, and no login of a student or a panel user opens it. No key or a wrong one: 401. Not set: 503 (the
link is switched off; the rest of the API works as always).

## In the code

`src/modules/integration/` (route and query), `requireInvoicingKey` in `src/http/auth.ts`, tests in
`tests/integration/invoicing.test.ts`.
