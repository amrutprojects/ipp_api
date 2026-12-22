import { z } from 'zod';

/*
 * The officer levels whose approval date the Super Admin may change (docs/APPROVAL_DATE_EDIT.md). The TP Auditor is not one:
 * its "approval" is tied to the batch's creation, not an officer decision. The order is the order the levels decide in.
 */
export const EDITABLE_LEVELS = ['DIVISION', 'COEP', 'HEAD_OFFICE'] as const;
export type EditableLevel = (typeof EDITABLE_LEVELS)[number];

const AT = 'Enter the date and time (YYYY-MM-DD HH:MM)';
/*
 * A day that exists (not 31 February) and a time of the day. zod runs this also after the pattern has failed, so a text that
 * is no date-time at all is simply refused here too.
 */
function isRealMoment(v: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(v);
  if (!m) return false;
  const [y, mo, d, h, mi, s] = m.slice(1).map((x) => Number(x ?? 0)) as [number, number, number, number, number, number];
  const day = new Date(Date.UTC(y, mo - 1, d));
  return day.getUTCFullYear() === y && day.getUTCMonth() === mo - 1 && day.getUTCDate() === d && h <= 23 && mi <= 59 && s <= 59;
}
/*
 * The new date and time, as the Super Admin types it in IST: a naive local date-time, "YYYY-MM-DDTHH:MM" (an <input
 * type="datetime-local">) or with a space, seconds optional. The service turns it into the absolute instant with
 * `AT TIME ZONE 'Asia/Kolkata'`; it is never read as UTC.
 */
export const localDateTime = z
  .string({ required_error: AT, invalid_type_error: AT })
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?$/, AT)
  .refine(isRealMoment, AT);

export const previewBody = z
  .object({
    batchId: z.string().uuid('Choose a batch'),
    level: z.enum(EDITABLE_LEVELS, { errorMap: () => ({ message: 'Choose a level: Divisional Officer, COEP or Head Office' }) }),
    at: localDateTime,
  })
  .strict();
export type PreviewBody = z.infer<typeof previewBody>;
