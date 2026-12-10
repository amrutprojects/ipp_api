import { z } from 'zod';
import { uuid } from '../../lib/text';
import { names } from './common.schemas';

export const centreParams = z.object({ centreId: uuid() });

/* The technologies a centre offers; none = it offers none. */
export const centreTechnologiesBody = z
  .object({
    codes: z
      .array(z.string().trim().toUpperCase().min(1).max(120), {
        invalid_type_error: 'codes must be a list',
        required_error: 'codes is required',
      })
      .max(200, 'At most 200 technologies')
      .refine((a) => new Set(a).size === a.length, 'Each technology may be listed only once'),
  })
  .strict();
export type CentreTechnologiesBody = z.infer<typeof centreTechnologiesBody>;

/* A technology added to a centre: its name (and Marathi name). */
export const newCentreTechnologyBody = z.object(names).strict();
export type NewCentreTechnologyBody = z.infer<typeof newCentreTechnologyBody>;
