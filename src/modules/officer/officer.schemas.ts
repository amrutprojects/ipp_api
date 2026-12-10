import { z } from 'zod';
import { blankAsMissing, listQuery } from '../../lib/paging';
import { content, uuid } from '../../lib/text';
import { BATCH_STATUSES, BULK_MAX, OFFICER_DISTRICTS_MAX, PAST_LEVELS, STAGES } from './officer.access';

/* The queries and bodies of the officers' screens, as Sarthi had them (ipp-approvals.validation.ts). */
export const APPLICATION_VIEWS = ['TO_DECIDE', 'SENT_ON', 'SENT_BACK', 'ALL'] as const;
export type ApplicationView = (typeof APPLICATION_VIEWS)[number];

export const REASON_MIN = 3;
export const REASON_MAX = 500;

const optional = <T extends z.ZodTypeAny>(t: T) => z.preprocess(blankAsMissing, t.optional());
const centreCode = optional(z.string().trim().min(1).max(60));
const id = (label: string) => optional(uuid(label).transform((v) => v.toLowerCase()));

export const listApplicationsQuery = listQuery(['stageUpdatedAt', 'name', 'registrationId'] as const).extend({
  view: z.preprocess(blankAsMissing, z.enum(APPLICATION_VIEWS).default('TO_DECIDE')),
  stage: optional(z.enum(STAGES)),
  past: optional(z.enum(PAST_LEVELS)),
  batchStatus: optional(z.enum(BATCH_STATUSES)),
  course: optional(z.string().trim().min(1).max(200)),
  batchId: id('Batch'),
  districtId: id('District'),
  centreCode,
});

export const listBatchesQuery = listQuery(['receivedAt', 'name'] as const).extend({
  status: optional(z.enum(BATCH_STATUSES)),
  districtId: id('District'),
  centreCode,
});

export const dashboardQuery = z.object({ centreCode });

export const idParams = z.object({ id: uuid().transform((v) => v.toLowerCase()) });
export const documentParams = idParams.extend({ code: z.string().min(1).max(100) });
export const userParams = z.object({ userId: uuid('User').transform((v) => v.toLowerCase()) });

const uniqueIds = (max: number, label: string) =>
  z
    .array(uuid(label).transform((v) => v.toLowerCase()), { invalid_type_error: `${label} ids must be a list` })
    .max(max, `At most ${max}`)
    .refine((ids) => new Set(ids).size === ids.length, 'The same id is there twice');

const reason = content('Reason', REASON_MAX, REASON_MIN);

export const approveManyBody = z
  .object({ ids: uniqueIds(BULK_MAX, 'Application').refine((ids) => ids.length > 0, 'At least one'), reason: reason.optional() })
  .strict();
export const approveBody = z.object({ reason: reason.optional() }).strict();
export const rejectBody = z.object({ reason }).strict();
export const headOfficeBody = z.object({ enabled: z.boolean() }).strict();
export const chainBody = z
  .object({ division: z.boolean().optional(), coep: z.boolean().optional(), headOffice: z.boolean().optional() })
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'Nothing to change');
export const officerDistrictsBody = z.object({ districtIds: uniqueIds(OFFICER_DISTRICTS_MAX, 'District') }).strict();

export type ListApplicationsQuery = z.infer<typeof listApplicationsQuery>;
export type ListBatchesQuery = z.infer<typeof listBatchesQuery>;
export type DashboardQuery = z.infer<typeof dashboardQuery>;
