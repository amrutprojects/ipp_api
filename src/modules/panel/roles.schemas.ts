import { z } from 'zod';
import { content, uuid } from '../../lib/text';
import { isPermission } from '../../program/permissions';

const permissions = z
  .array(z.string().refine(isPermission, 'Unknown permission'), { invalid_type_error: 'Permissions must be a list' })
  .max(200)
  .transform((a) => [...new Set(a)]);

const fields = {
  name: content('Role name', 80, 2),
  description: z.union([content('Description', 300), z.null()]),
  is_active: z.boolean({ invalid_type_error: 'is_active must be true or false' }),
  permissions,
};

export const newRoleBody = z
  .object(fields)
  .partial({ description: true, is_active: true })
  .strict();
export type NewRoleBody = z.infer<typeof newRoleBody>;

export const updateRoleBody = z
  .object(fields)
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'Nothing to change');
export type UpdateRoleBody = z.infer<typeof updateRoleBody>;

export const roleParams = z.object({ id: uuid() });
