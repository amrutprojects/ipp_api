import { z } from 'zod';
import { content, email, mobileNumber, normaliseMobile, password, uuid } from '../../lib/text';
import { isPermission } from '../../program/permissions';

/*
 * Sign-in with the e-mail or the username. `email` is the name the panel has always sent it under; `login` is either. An
 * existing password is only compared, so no rule but its length.
 */
export const loginBody = z
  .object({
    login: z.string({ invalid_type_error: 'Email or username must be text' }).trim().toLowerCase().max(254).optional(),
    email: z.string({ invalid_type_error: 'Email must be text' }).trim().toLowerCase().max(254).optional(),
    password: z
      .string({ required_error: 'Password is required', invalid_type_error: 'Password must be text' })
      .min(1, 'Password is required')
      .max(200, 'Password must be at most 200 characters'),
  })
  .strict()
  .transform((b) => ({ login: b.login || b.email || '', password: b.password }))
  .refine((b) => b.login.length > 0, { message: 'Email or username is required', path: ['login'] });
export type LoginBody = z.infer<typeof loginBody>;

const username = z
  .string({ required_error: 'Username is required', invalid_type_error: 'Username must be text' })
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9._-]{3,60}$/, 'Username must be 3–60 characters: letters, digits, dot, dash or underscore');

const mobile = z.union([mobileNumber('Mobile number').transform(normaliseMobile), z.literal('').transform(() => null), z.null()]);

const centreIds = z
  .array(uuid('Centre'), { invalid_type_error: 'Centres must be a list' })
  .max(500, 'At most 500 centres')
  .transform((a) => [...new Set(a.map((id) => id.toLowerCase()))]);

/* The user's own grants (allowed) and denials (not allowed), over the role's permissions. */
const overrides = z
  .array(
    z
      .object({
        permission: z.string().refine(isPermission, 'Unknown permission'),
        allowed: z.boolean({ required_error: 'allowed is required', invalid_type_error: 'allowed must be true or false' }),
      })
      .strict(),
    { invalid_type_error: 'Permissions must be a list' },
  )
  .max(200)
  .refine((a) => new Set(a.map((o) => o.permission)).size === a.length, 'Each permission may be listed only once');

const fields = {
  name: content('Name', 150, 2),
  username,
  email,
  mobile,
  role_id: uuid('Role'),
  /* Every centre, now and later (else centre_ids). */
  all_centres: z.boolean({ invalid_type_error: 'all_centres must be true or false' }),
  centre_ids: centreIds,
  permissions: overrides,
  /* A Divisional Officer's districts (officer.division): they decide the forms of these districts' batches. */
  district_ids: z
    .array(uuid('District'), { invalid_type_error: 'Districts must be a list' })
    .max(200, 'At most 200 districts')
    .transform((a) => [...new Set(a.map((id) => id.toLowerCase()))]),
};

export const newUserBody = z
  .object({ ...fields, password, mobile: fields.mobile.optional(), all_centres: fields.all_centres.default(false) })
  .partial({ centre_ids: true, permissions: true, district_ids: true })
  .strict();
export type NewUserBody = z.infer<typeof newUserBody>;

/* Any of the fields; the password is changed with PUT /manage/users/:id/password. */
export const updateUserBody = z
  .object(fields)
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'Nothing to change');
export type UpdateUserBody = z.infer<typeof updateUserBody>;

export const passwordBody = z.object({ password }).strict();

export const userParams = z.object({ id: uuid() });
export const userStatusBody = z
  .object({
    is_active: z.boolean({ required_error: 'is_active is required', invalid_type_error: 'is_active must be true or false' }),
  })
  .strict();

export const userListQuery = z
  .object({
    search: z.string().trim().max(100).optional(),
    role_id: uuid('Role').optional(),
    centre_id: uuid('Centre').optional(),
    status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
  })
  .strict();
export type UserListQuery = z.infer<typeof userListQuery>;
