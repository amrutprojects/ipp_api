import type { Db } from '../db/pool';
import { MOBILE_RE, normaliseMobile } from '../lib/text';
import type { Form } from './constants';
import type { Program } from './masters';
import { middleNameOf } from './student-name';

/* The longest name the sign-in account holds (student_accounts.first_name / middle_name / last_name). */
const ACCOUNT_NAME_MAX = 100;

/*
 * The Father Name a draft is shown with: its own; until step 1 is completed, and as long as nothing was ever saved in the field,
 * the account's middle name (the form asks for no middle name, and Father Name stands for it: student-name.ts). A value that was
 * emptied stays empty, and so does a switched-off field. Only shown: it is stored when the step is saved with it.
 */
export function fatherNameOf(
  program: Program,
  p: { data: Record<string, unknown>; basic_completed_at: Date | null } | null,
  middleName: string | null,
): string {
  const own = p?.data.father_name;
  if (typeof own === 'string') return own;
  return program.field('father_name')?.isActive && !p?.basic_completed_at ? (middleName ?? '') : '';
}

/*
 * Copies the name and the mobile number of a student's form to their sign-in account, in the transaction that saves the form:
 *
 *   first_name, last_name   as in the form
 *   middle_name             the form's Father Name, without the last name when it ends with it ("Suresh Patil" → "Suresh")
 *   mobile                  as 10 digits (the OTP is sent to it by SMS)
 *
 * `values` = the checked values to copy, and only those; `lastName` = the student's last name, to take off the Father Name. A
 * value that is blank, of a switched-off field, or that the account cannot hold leaves the account's own: a name of more than
 * 100 characters, no 10-digit Indian mobile number. Nothing different = nothing written. Never the e-mail (the sign-in), the
 * password or an OTP; full_name follows by itself, and the centre by its own trigger (migration 0017).
 */
export async function copyToAccount(db: Db, program: Program, accountId: string, values: Form, lastName: string): Promise<void> {
  const active = new Set(program.activeFields().map((f) => f.key));
  const given = (key: string) => (active.has(key) ? (values[key] ?? '').trim() : '');
  const name = (v: string) => (v.length <= ACCOUNT_NAME_MAX ? v : '');
  const mobile = normaliseMobile(given('mobile_number'));
  const copied = [
    name(given('first_name')),
    name(middleNameOf(given('father_name'), lastName)),
    name(given('last_name')),
    MOBILE_RE.test(mobile) ? mobile : '',
  ].map((v) => v || null);
  if (copied.every((v) => v === null)) return;
  await db.query(
    `UPDATE student_accounts SET first_name = coalesce($2, first_name), middle_name = coalesce($3, middle_name),
       last_name = coalesce($4, last_name), mobile = coalesce($5, mobile)
     WHERE id = $1 AND (first_name <> $2 OR middle_name IS DISTINCT FROM coalesce($3, middle_name) OR last_name <> $4 OR mobile <> $5)`,
    [accountId, ...copied],
  );
}
