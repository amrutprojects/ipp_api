import { z } from 'zod';

/*
 * The officer levels whose approval date the Super Admin may change (docs/APPROVAL_DATE_EDIT.md). The TP Auditor is not one:
 * its "approval" is tied to the batch's creation, not an officer decision. The order is the order the levels decide in.
 */
export const EDITABLE_LEVELS = ['DIVISION', 'COEP', 'HEAD_OFFICE'] as const;
export type EditableLevel = (typeof EDITABLE_LEVELS)[number];

const AT = 'Enter the date and time (YYYY-MM-DD HH:MM)';
/*
 * The new date and time, as the Super Admin types it in IST: a naive local date-time, "YYYY-MM-DDTHH:MM" (an <input
 * type="datetime-local">) or with a space, seconds optional. The service turns it into the absolute instant with
 * `AT TIME ZONE 'Asia/Kolkata'`; it is never read as UTC.
 */
export const localDateTime = z
  .string({ required_error: AT, invalid_type_error: AT })
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?$/, AT)
  .refine((v) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(v)!;
    const [, , mo, d, h, mi] = m.map(Number);
    return mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && h <= 23 && mi <= 59;
  }, AT);

export const previewBody = z
  .object({
    batchId: z.string().uuid('Choose a batch'),
    level: z.enum(EDITABLE_LEVELS, { errorMap: () => ({ message: 'Choose a level: Divisional Officer, COEP or Head Office' }) }),
    at: localDateTime,
  })
  .strict();
export type PreviewBody = z.infer<typeof previewBody>;
