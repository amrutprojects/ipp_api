import { z } from 'zod';
import { env } from '../config/env';
import { rows } from '../db/pool';
import { blankAsMissing, contains } from '../lib/paging';
import { isDate, uuid } from '../lib/text';
import { centreSql, type Centres } from './scope';

/*
 * The filters every student list offers, over student_accounts `a` and its application `p` (may be missing). Name and mobile
 * match a part; a blank value is the same as none. documents = every uploaded document verified by the Auditor, or not;
 * final = finally approved or not. created_from / created_to = the account was created on or after / on or before that day
 * where the program is run (APP_TIMEZONE), both days included.
 */
const checkState = z.enum(['VERIFIED', 'NOT_VERIFIED'], { errorMap: () => ({ message: 'Choose Verified or Not verified' }) });
const day = (message: string) =>
  z.preprocess(blankAsMissing, z.string({ invalid_type_error: message }).trim().refine(isDate, message).optional());
export const studentFilterFields = {
  name: z.preprocess(blankAsMissing, z.string().trim().max(100, 'Name must be at most 100 characters').optional()),
  mobile: z.preprocess(
    blankAsMissing,
    z
      .string()
      .trim()
      .regex(/^\d{1,15}$/, 'Mobile number must be digits')
      .optional(),
  ),
  district_id: z.preprocess(blankAsMissing, uuid('District').optional()),
  caste_id: z.preprocess(blankAsMissing, uuid('Category').optional()),
  technology_id: z.preprocess(blankAsMissing, uuid('Technology').optional()),
  centre_id: z.preprocess(blankAsMissing, uuid('Centre').optional()),
  documents: z.preprocess(blankAsMissing, checkState.optional()),
  final: z.preprocess(blankAsMissing, checkState.optional()),
  created_from: day('Enter a valid start date'),
  created_to: day('Enter a valid end date'),
};
/* centres: the panel user's (program/scope.ts); never from the request. */
export type StudentFilters = z.infer<z.ZodObject<typeof studentFilterFields>> & { search?: string; centres?: Centres };

/*
 * The current names of the form's District, Caste (Marathi), Technology and Center Name. The form keeps the Technology as
 * the choice's code: its name is the one of the choice with that code, a deleted one only when no other has it.
 */
export const FILTER_JOINS = `
  LEFT JOIN districts dd ON dd.id = p.district_id
  LEFT JOIN program_options co ON co.id = p.caste_id AND co.kind = 'CASTE'
  LEFT JOIN LATERAL (
    SELECT o.name_en FROM program_options o WHERE o.kind = 'TECHNOLOGY' AND o.code = p.data ->> 'technology'
    ORDER BY o.deleted_at NULLS FIRST LIMIT 1
  ) te ON true
  LEFT JOIN centres ce ON ce.id = a.centre_id`;

export const FILTER_COLUMNS = `p.registration_code, dd.name AS district, p.district_id, coalesce(co.name_mr, co.name_en) AS category,
  te.name_en AS technology_name, ce.name AS centre, (p.documents_verified_at IS NOT NULL) AS documents_verified, (p.approval_stage IS NOT DISTINCT FROM 'APPROVED') AS final_verified`;

export interface FilterRow {
  registration_code: string | null;
  district: string | null;
  district_id: string | null;
  category: string | null;
  technology_name: string | null;
  centre: string | null;
  documents_verified: boolean;
  final_verified: boolean;
}

/* The filtered columns as every list shows them. */
export const filterDto = (r: FilterRow) => ({
  district: r.district,
  district_id: r.district_id,
  category: r.category,
  technology: r.technology_name,
  centre: r.centre,
  documents_verified: r.documents_verified,
  final_verified: r.final_verified,
});

const SHORT_NAME = `(a.first_name || ' ' || a.last_name)`;

/* Adds the filters' values to `params` and returns the conditions (each starting with AND). */
export function filterSql(q: StudentFilters, params: unknown[]): string {
  const add = (v: unknown) => `$${params.push(v)}`;
  let where = centreSql(q.centres ?? null, 'a.centre_id', params);
  if (q.search) {
    const n = add(contains(q.search));
    where += ` AND (a.full_name ILIKE ${n} OR ${SHORT_NAME} ILIKE ${n} OR a.email ILIKE ${n} OR a.mobile LIKE ${n}
      OR p.registration_code ILIKE ${n})`;
  }
  if (q.name) {
    const n = add(contains(q.name));
    where += ` AND (a.full_name ILIKE ${n} OR ${SHORT_NAME} ILIKE ${n})`;
  }
  if (q.mobile) where += ` AND a.mobile LIKE ${add(contains(q.mobile))}`;
  if (q.district_id) where += ` AND p.district_id = ${add(q.district_id)}`;
  if (q.caste_id) where += ` AND p.caste_id = ${add(q.caste_id)}`;
  /* The form keeps the Technology as the choice's code; the filter gives the choice's id. */
  if (q.technology_id)
    where += ` AND p.data ->> 'technology' = (SELECT o.code FROM program_options o WHERE o.id = ${add(q.technology_id)} AND o.kind = 'TECHNOLOGY')`;
  /* The student's centre: the form's Center Name, or the one the student was given (student_accounts.centre_id). */
  if (q.centre_id) where += ` AND a.centre_id = ${add(q.centre_id)}`;
  if (q.documents) where += ` AND p.documents_verified_at IS ${q.documents === 'VERIFIED' ? 'NOT NULL' : 'NULL'}`;
  if (q.final) where += ` AND p.approval_stage IS ${q.final === 'VERIFIED' ? 'NOT DISTINCT' : 'DISTINCT'} FROM 'APPROVED'`;
  /* From the start of the first day to the end of the last one, where the program is run. */
  if (q.created_from || q.created_to) {
    const zone = add(env.APP_TIMEZONE);
    if (q.created_from) where += ` AND a.created_at >= (${add(q.created_from)}::date)::timestamp AT TIME ZONE ${zone}`;
    if (q.created_to) where += ` AND a.created_at < (${add(q.created_to)}::date + 1)::timestamp AT TIME ZONE ${zone}`;
  }
  return where;
}

type Choice = { id: string; name: string };

/* Choices of the District and Centre filters: active districts; every centre of the user that is not deleted. */
export async function filterChoices(scope: Centres): Promise<{ districts: Choice[]; centres: Choice[] }> {
  const params: unknown[] = [];
  const [districts, centres] = await Promise.all([
    rows<Choice>(`SELECT id, name FROM districts WHERE is_active ORDER BY lower(name)`),
    rows<Choice>(`SELECT id, name FROM centres WHERE deleted_at IS NULL${centreSql(scope, 'id', params)} ORDER BY lower(name)`, params),
  ]);
  return { districts, centres };
}
