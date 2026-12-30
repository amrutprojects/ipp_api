import { z } from 'zod';
import { blankAsMissing } from '../../lib/paging';
import { content, isDate, uuid } from '../../lib/text';
import { BATCH_NAME_MAX, BATCH_SIZE, DELIVERY_MODES } from '../../program/constants';
import { blankToNull, panelListQuery, studentIds } from './common';
import { pdfLayout } from './students.schemas';

export const batchParams = z.object({ id: uuid() });

/* The Batches list's filters (GET /manage/batches); a blank value is the same as none. */
/*
 * The batch's execution status (batches.service.ts executionStatus): NOT_STARTED (Batch Created) and READY (every student
 * final approved) before the start; SCHEDULED (started, its start date still to come), ONGOING (from its start date to the day
 * before its end date), END_DUE (its end date reached, not ended yet) after it; ENDED once the Auditor ended it.
 */
export const BATCH_STATUSES = ['NOT_STARTED', 'READY', 'SCHEDULED', 'ONGOING', 'END_DUE', 'ENDED'] as const;
export type BatchExecution = (typeof BATCH_STATUSES)[number];
export const BATCH_CAPACITIES = ['COMPLETE', 'NOT_FULL'] as const;
/* Where students of the batch are now: an officer level, final approved, or sent back to the Auditor. */
export const BATCH_PLACES = ['DIVISION', 'COEP', 'HEAD_OFFICE', 'ADMIN', 'APPROVED', 'AUDITOR'] as const;
export const BATCH_REJECTED = ['YES', 'NO'] as const;
const pick = <T extends readonly [string, ...string[]]>(values: T, message: string) =>
  z.preprocess(blankAsMissing, z.enum(values, { errorMap: () => ({ message }) }).optional());
const filterDay = (message: string) =>
  z.preprocess(blankAsMissing, z.string({ invalid_type_error: message }).trim().refine(isDate, message).optional());
const filterId = (label: string) => z.preprocess(blankAsMissing, uuid(label).optional());

/*
 * Search, then: the batch's centre, district, technology and delivery mode; its execution status (BATCH_STATUSES, worked out
 * from its dates and whether it was started and ended); full or not; where its students are (at least one there); with rejected students
 * or none; the day it was created and its start date, from / to (both days included).
 */
export const batchListQuery = panelListQuery(['createdAt', 'name'] as const)
  .extend({
    centre_id: filterId('Centre'),
    district_id: filterId('District'),
    technology_id: filterId('Technology'),
    delivery_mode: pick(DELIVERY_MODES, 'Select a valid delivery mode'),
    status: pick(BATCH_STATUSES, 'Choose a batch status'),
    capacity: pick(BATCH_CAPACITIES, 'Choose Complete or Incomplete'),
    place: pick(BATCH_PLACES, 'Choose where the students are'),
    rejected: pick(BATCH_REJECTED, 'Choose Yes or No'),
    created_from: filterDay('Enter a valid date'),
    created_to: filterDay('Enter a valid date'),
    start_from: filterDay('Enter a valid date'),
    start_to: filterDay('Enter a valid date'),
  })
  .superRefine((q, ctx) => {
    const after = 'End date must be on or after the start date';
    if (q.created_from && q.created_to && q.created_to < q.created_from)
      ctx.addIssue({ code: 'custom', path: ['created_to'], message: after });
    if (q.start_from && q.start_to && q.start_to < q.start_from) ctx.addIssue({ code: 'custom', path: ['start_to'], message: after });
  });
export type BatchListQuery = z.infer<typeof batchListQuery>;

const nothingToMissing = (v: unknown) => blankToNull(v) ?? undefined;

/* A day (YYYY-MM-DD); null clears it. */
const day = (message: string) =>
  z.preprocess(blankToNull, z.string({ invalid_type_error: message }).trim().refine(isDate, message).nullable().optional());

const NO_TECHNOLOGY = 'Please select a technology.';
const schedule = {
  start_date: day('Enter a valid start date'),
  end_date: day('Enter a valid end date'),
  /* Never empty: none (or null) = offline for a new batch, unchanged for another. */
  delivery_mode: z.preprocess(
    nothingToMissing,
    z.enum(DELIVERY_MODES, { errorMap: () => ({ message: 'Select a valid delivery mode' }) }).optional(),
  ),
  /* A technology master ID; the service also checks unchanged IDs on edit. */
  technology: z.string({ invalid_type_error: NO_TECHNOLOGY }).uuid(NO_TECHNOLOGY).optional(),
};

const name = content('Batch name', BATCH_NAME_MAX, 2);

/* A day (YYYY-MM-DD) that must be given. */
const requiredDay = (label: string) =>
  z
    .string({ required_error: `${label} is required`, invalid_type_error: `Enter a valid ${label.toLowerCase()}` })
    .trim()
    .min(1, `${label} is required`)
    .refine(isDate, `Enter a valid ${label.toLowerCase()}`);

/* The end date after the start date (when both are valid days). */
const endAfterStart = (b: { start_date: string; end_date: string }, ctx: z.RefinementCtx) => {
  if (isDate(b.start_date) && isDate(b.end_date) && b.end_date <= b.start_date)
    ctx.addIssue({ code: 'custom', path: ['end_date'], message: 'End date must be after the start date' });
};

/* A new batch: its start and end dates must be given (null or blank = not given); on edit (below) they stay optional. */
export const createBatchBody = z
  .object({
    name,
    centre_id: uuid('Centre'),
    ids: studentIds({ max: BATCH_SIZE.MAX, twice: 'Each student may be listed only once', list: 'Students must be a list' }),
    ...schedule,
    start_date: z.preprocess(nothingToMissing, requiredDay('Start date')),
    end_date: z.preprocess(nothingToMissing, requiredDay('End date')),
    technology: z.string({ required_error: NO_TECHNOLOGY, invalid_type_error: NO_TECHNOLOGY }).uuid(NO_TECHNOLOGY),
  })
  .strict()
  .superRefine(endAfterStart);
export type CreateBatchBody = z.infer<typeof createBatchBody>;

/* Add Candidates: approved students waiting for a batch, at most the batch's free places (the service checks). */
export const addMembersBody = z
  .object({ ids: studentIds({ max: BATCH_SIZE.MAX, twice: 'Each student may be listed only once', list: 'Students must be a list' }) })
  .strict();
export type AddMembersBody = z.infer<typeof addMembersBody>;

export const updateBatchBody = z
  .object({ name: name.optional(), centre_id: uuid('Centre').optional(), ...schedule })
  .strict()
  .refine((b) => Object.values(b).some((v) => v !== undefined), 'Nothing to change');
export type UpdateBatchBody = z.infer<typeof updateBatchBody>;

/* Starting or ending a batch: the signed-in user's e-mail and password again (the final confirmation). */
const runConfirmation = {
  email: z
    .string({ required_error: 'Email is required', invalid_type_error: 'Email must be text' })
    .trim()
    .min(1, 'Email is required')
    .max(254),
  password: z
    .string({ required_error: 'Password is required', invalid_type_error: 'Password must be text' })
    .min(1, 'Password is required')
    .max(200, 'Password must be at most 200 characters'),
};

/*
 * Starting a batch: the confirmation, and the batch's From and To dates (days, no time). The From date is any day,
 * past or future; the To date is after it.
 */
export const batchStartBody = z
  .object({ ...runConfirmation, start_date: requiredDay('Start date'), end_date: requiredDay('End date') })
  .strict()
  .superRefine(endAfterStart);
export type BatchStartBody = z.infer<typeof batchStartBody>;

/*
 * Ending a batch: the confirmation, and the day it ended (its end date, no time). Not before the end date set at the start
 * nor after today: checked by the service, which knows the batch and the program's day.
 */
export const batchRunBody = z.object({ ...runConfirmation, end_date: requiredDay('End date') }).strict();
export type BatchRunBody = z.infer<typeof batchRunBody>;

/* The PDF of one batch's students: a list of the main columns (list, the default) or a block per student (details). */
export const batchPdfQuery = z.object({ layout: pdfLayout });
