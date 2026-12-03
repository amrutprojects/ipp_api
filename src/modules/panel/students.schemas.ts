import { z } from 'zod';
import { APPLICATION_STAGES, APPROVAL_FILTERS, STAGES, type ApplicationStage, type Stage } from '../../program/constants';
import { studentFilterFields } from '../../program/filters';
import { given, panelListQuery, searchText } from './common';

const codes = <T extends string>(of: Record<T, string>) => Object.keys(of) as [T, ...T[]];

/*
 * The student list: search, the filters of every student list, how far a form got, its approval, its follow-up status.
 * Sorted by when the account was created (newest first unless sortOrder=ASC) or by name (sortBy=name: A–Z, Z–A with DESC).
 */
export const studentListQuery = panelListQuery(['createdAt', 'name'] as const).extend({
  ...studentFilterFields,
  name: searchText('Name'),
  /* How far the form got, then whom it is with. */
  application_stage: given(
    z.enum(codes<ApplicationStage>(APPLICATION_STAGES), { errorMap: () => ({ message: 'Choose a stage' }) }).optional(),
  ),
  stage: given(z.enum(codes<Stage>(STAGES), { errorMap: () => ({ message: 'Choose a stage' }) }).optional()),
  /* The current follow-up status (the code of a status of Masters → Dropdown lists → Follow-up status); NONE = not followed up yet. */
  follow_up: given(
    z
      .string({ invalid_type_error: 'Choose a follow-up status' })
      .regex(/^[A-Za-z0-9_]{1,20}$/, 'Choose a follow-up status')
      .optional(),
  ),
  /* AWAITING / RETURNED = with the Auditor (RETURNED: sent back); or a stage. */
  approval: given(z.enum(APPROVAL_FILTERS, { errorMap: () => ({ message: 'Choose a stage' }) }).optional()),
}).superRefine((q, ctx) => {
  if (q.created_from && q.created_to && q.created_to < q.created_from)
    ctx.addIssue({ code: 'custom', path: ['created_to'], message: 'End date must be on or after the start date' });
});
export type StudentListQuery = z.infer<typeof studentListQuery>;
