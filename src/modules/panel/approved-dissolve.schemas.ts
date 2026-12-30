import type { z } from 'zod';
import { batchRunBody } from './batches.schemas';

/* Dissolve approved batch: the signed-in user's e-mail (or username) and password again. No reason: nothing would keep it. */
export const dissolveApprovedBody = batchRunBody.omit({ end_date: true });
export type DissolveApprovedBody = z.infer<typeof dissolveApprovedBody>;
