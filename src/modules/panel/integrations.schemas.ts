import { z } from 'zod';
import { hasControlChars, uuid } from '../../lib/text';

/*
 * External Integration (Super Admin → External Integration): what the Super Admin saves against a panel user, and what a
 * staff member asks for. The password is never sent back: the list and the form show only that one is saved.
 */
export const APP_URL_NEEDED = 'Application URL is required';
export const APP_URL_TEXT =
  'Enter the application’s full address, starting with https:// (for example https://lms.sarthi.coeptech.ac.in), with no ? or #';
export const APP_URL_MAX = 500;

/*
 * The application's address: https:// with a host name that has a dot, no user name or password, no spaces, and no ?query
 * or #part (the sign-in API's path is added to it). A slash at its end is dropped.
 */
export const isAppAddress = (v: string): boolean => {
  if (!v || /\s/.test(v) || hasControlChars(v) || v.includes('?') || v.includes('#')) return false;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && u.hostname.includes('.') && !u.hostname.endsWith('.') && !u.username && !u.password;
  } catch {
    return false;
  }
};

const appUrl = z
  .string({ required_error: APP_URL_NEEDED, invalid_type_error: 'Application URL must be text' })
  .trim()
  .superRefine((v, ctx) => {
    const message = !v
      ? APP_URL_NEEDED
      : v.length > APP_URL_MAX
        ? `Application URL must be at most ${APP_URL_MAX} characters`
        : !isAppAddress(v)
          ? APP_URL_TEXT
          : null;
    if (message) ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  })
  .transform((v) => v.replace(/\/+$/, ''));

/* The staff member's e-mail in the application (LMS Lite signs staff in with their e-mail), lower case. */
const externalEmail = z
  .string({ required_error: 'Username / Email is required', invalid_type_error: 'Username / Email must be text' })
  .trim()
  .toLowerCase()
  .superRefine((v, ctx) => {
    const message = !v
      ? 'Username / Email is required'
      : v.length > 254
        ? 'Username / Email must be at most 254 characters'
        : !z.string().email().safeParse(v).success
          ? 'Enter the staff member’s email address in the application'
          : null;
    if (message) ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  });

/* Kept as typed (spaces too): it is the application's password, not ours. */
export const PASSWORD_MAX = 200;
const externalPassword = z
  .string({ required_error: 'Password is required', invalid_type_error: 'Password must be text' })
  .max(PASSWORD_MAX, `Password must be at most ${PASSWORD_MAX} characters`)
  .refine((v) => v.trim().length > 0, 'Password is required')
  .refine((v) => !hasControlChars(v), 'Password contains characters that cannot be saved');

/* The button's label: 2 to 60 characters ("LMS"); one message, "required" when empty. */
const appName = z
  .string({ required_error: 'Application name is required', invalid_type_error: 'Application name must be text' })
  .trim()
  .superRefine((v, ctx) => {
    const message = !v
      ? 'Application name is required'
      : v.length < 2
        ? 'Application name must be at least 2 characters'
        : v.length > 60
          ? 'Application name must be at most 60 characters'
          : hasControlChars(v)
            ? 'Application name contains characters that cannot be saved'
            : null;
    if (message) ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  })
  .transform((v) => v.normalize('NFC'));

const isActive = z.boolean({ required_error: 'Status is required', invalid_type_error: 'Status must be true or false' });

const fields = {
  panel_user_id: uuid('User'),
  application_name: appName,
  application_url: appUrl,
  external_username: externalEmail,
  password: externalPassword,
  is_active: isActive,
};

export const newIntegrationBody = z.object(fields).partial({ is_active: true }).strict();
export type NewIntegrationBody = z.infer<typeof newIntegrationBody>;

/* Any of the fields; the password left out keeps the saved one. */
export const updateIntegrationBody = z
  .object(fields)
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'Nothing to change');
export type UpdateIntegrationBody = z.infer<typeof updateIntegrationBody>;

export const integrationStatusBody = z.object({ is_active: isActive }).strict();

export const integrationParams = z.object({ id: uuid() });

export const integrationListQuery = z
  .object({
    search: z.string().trim().max(100).optional(),
    user_id: uuid('User').optional(),
    status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
  })
  .strict();
export type IntegrationListQuery = z.infer<typeof integrationListQuery>;
