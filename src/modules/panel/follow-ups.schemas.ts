import { z } from 'zod';
import { hasControlChars } from '../../lib/text';

const NOTE_MAX = 1000;
export const CHOOSE_STATUS = 'Choose a follow-up status';

export const followUpBody = z
  .object({
    /* The code of a status switched on in Masters → Dropdown lists → Follow-up status (checked when it is saved). */
    status: z.string({ required_error: CHOOSE_STATUS, invalid_type_error: CHOOSE_STATUS }).trim().min(1, CHOOSE_STATUS).max(20, CHOOSE_STATUS),
    /* Blank = none; line breaks are kept. */
    note: z
      .string({ invalid_type_error: 'Note must be text' })
      .trim()
      .max(NOTE_MAX, `Note must be at most ${NOTE_MAX} characters`)
      .refine((v) => !hasControlChars(v), 'Note contains characters that cannot be saved')
      .optional(),
  })
  .strict();
export type FollowUpBody = z.infer<typeof followUpBody>;
