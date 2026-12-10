import crypto from 'node:crypto';
import { once } from 'node:events';
import { pipeline } from 'node:stream';
import { DatabaseError } from 'pg';
import { z } from 'zod';
import { one, transaction } from '../../db/pool';
import { Api } from '../../http/api';
import { panelOf, type PanelUser, type StudentAccount } from '../../http/auth';
import { AppError } from '../../http/errors';
import { created, ok } from '../../http/respond';
import { uploadedFiles } from '../../http/upload';
import { hashPassword } from '../../lib/passwords';
import { email, mobileNumber, normaliseMobile, personName, uuid } from '../../lib/text';
import { registrationState, setRegistration } from '../../program/registration';
import { inCentres } from '../../program/scope';
import { audit } from '../../services/audit';
import { ensureApplication } from '../student/accounts.service';
import { docTypeParams, saveStepBody, stepParams, submitBody } from '../student/application.schemas';
import { applicationService } from '../student/application.service';
import { documentsService } from '../student/documents.service';
import { submit } from '../student/submission.service';
import { actor, STUDENT_NOT_FOUND } from './common';

/*
 * The centre fills a student's form (students.create): the student visits the centre, and its panel user makes the account
 * and fills steps 1–3 and submits, through the same checks as the student's own form. The centre of the form is always the
 * account's. While self-registration is open the student can later sign in with "Forgot password" on the e-mail given here;
 * while it is closed students do not log in (program/registration.ts).
 */
export const centreFormApi = new Api('Panel: form filled at the centre');
const api = centreFormApi;

const newStudentBody = z
  .object({
    first_name: personName('First name', 100),
    middle_name: z.string().trim().max(100).optional(),
    last_name: personName('Last name', 100),
    email,
    mobile_number: mobileNumber('Mobile number'),
    centre_id: uuid('Centre').optional(),
  })
  .strict();
const draftParams = z.object({ id: uuid('Student').transform((v) => v.toLowerCase()) });
const stepDraftParams = draftParams.merge(stepParams);
const docDraftParams = draftParams.merge(docTypeParams);
const CAN = { auth: 'panel', can: 'students.create', notFound: STUDENT_NOT_FOUND } as const;
export const NEW_STUDENT_BY_CENTRE = "A new student is added by their centre's login.";

/* The account the panel fills, of the user's centres, while its form is a draft (else 404 / 409). */
async function draftAccount(user: PanelUser, id: string): Promise<StudentAccount> {
  const a = await one<StudentAccount & { status: string | null }>(
    `SELECT a.id, a.first_name, a.middle_name, a.last_name, a.email, a.mobile, a.centre_id, a.verified_at, a.password_changed_at,
            p.status
       FROM student_accounts a LEFT JOIN applications p ON p.account_id = a.id AND p.deleted_at IS NULL
      WHERE a.id = $1 AND a.deleted_at IS NULL`,
    [id],
  );
  if (!a || !inCentres(user.centres, a.centre_id)) throw AppError.notFound(STUDENT_NOT_FOUND);
  const { status: _status, ...account } = a;
  return account;
}

api.post(
  '/manage/applicants/new',
  { ...CAN, status: 201, summary: 'Makes the account of a student who registers at the centre', returns: '{ id, centre_id }', body: newStudentBody },
  async ({ req, res, body }) => {
    const user = panelOf(res);
    /* A student is added by the login of their centre, never by the Super Admin. */
    if (user.isSuper) throw AppError.forbidden(NEW_STUDENT_BY_CENTRE);
    let centre = body.centre_id?.toLowerCase() ?? null;
    if (!centre) {
      if (user.centres?.length !== 1) throw AppError.validation([{ field: 'body.centre_id', message: 'Select the centre' }]);
      centre = user.centres[0];
    }
    if (!inCentres(user.centres, centre)) throw AppError.validation([{ field: 'body.centre_id', message: 'Select one of your centres' }]);
    const usable = await one(`SELECT 1 FROM centres WHERE id = $1 AND is_active AND deleted_at IS NULL`, [centre]);
    if (!usable) throw AppError.validation([{ field: 'body.centre_id', message: 'Select a valid centre' }]);
    const mobile = normaliseMobile(body.mobile_number);
    const made = await transaction(async (db) => {
      const taken = await one<{ email: string; mobile: string }>(
        `SELECT email, mobile FROM student_accounts WHERE deleted_at IS NULL AND (lower(email) = lower($1) OR mobile = $2) LIMIT 1`,
        [body.email, mobile],
        db,
      );
      if (taken)
        throw AppError.conflict(
          taken.email.toLowerCase() === body.email.toLowerCase()
            ? 'A student with this e-mail address is already registered.'
            : 'A student with this mobile number is already registered.',
          'STUDENT_EXISTS',
        );
      /* No password the student knows: they choose one with "Forgot password" when they want to sign in. */
      const account = (await one<{ id: string }>(
        `INSERT INTO student_accounts (first_name, middle_name, last_name, email, mobile, password_hash, centre_id, verified_at, added_at_centre)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now(), true) RETURNING id`,
        [
          body.first_name,
          body.middle_name || null,
          body.last_name,
          body.email,
          mobile,
          await hashPassword(crypto.randomBytes(24).toString('base64url')),
          centre,
        ],
        db,
      ))!;
      await ensureApplication(db, account.id);
      await db.query(`UPDATE applications SET data = data || $2::jsonb WHERE account_id = $1`, [
        account.id,
        JSON.stringify({ centre_id: centre }),
      ]);
      await audit.inTx(db, req, {
        action: 'edp.account.create_at_centre',
        resource: 'student_account',
        resourceId: account.id,
        actor: actor(user),
        details: { centreId: centre },
      });
      return account;
    }).catch((err: unknown) => {
      if (err instanceof DatabaseError && err.constraint === 'uq_student_accounts_email')
        throw AppError.conflict('A student with this e-mail address is already registered.', 'STUDENT_EXISTS');
      throw err;
    });
    created(res, { id: made.id, centre_id: centre }, 'Student registered');
  },
);

api.get(
  '/manage/applicants/:id/draft',
  { ...CAN, summary: 'The student’s form, as the student sees it', returns: 'Application', params: draftParams },
  async ({ res, params }) => ok(res, await applicationService.get(await draftAccount(panelOf(res), params.id))),
);

api.put(
  '/manage/applicants/:id/draft/steps/:step',
  { ...CAN, summary: 'Saves step 1 or 2 of the student’s form (the centre stays the account’s)', returns: 'Application', params: stepDraftParams, body: saveStepBody },
  async ({ res, params, body }) => {
    const step = params.step === '1' ? 1 : params.step === '2' ? 2 : null;
    if (!step) throw AppError.validation([{ field: 'params.step', message: 'The step must be 1 or 2' }]);
    const account = await draftAccount(panelOf(res), params.id);
    const data = 'centre_id' in body.data || step === 1 ? { ...body.data, centre_id: account.centre_id ?? '' } : body.data;
    ok(res, await applicationService.saveStep(account, step, { ...body, data }), 'Saved');
  },
);

api.post(
  '/manage/applicants/:id/draft/documents',
  { ...CAN, summary: 'Uploads documents of step 3 of the student’s form', returns: 'Application', params: draftParams, upload: true },
  async ({ req, res, params }) =>
    ok(res, await documentsService.upload(await draftAccount(panelOf(res), params.id), uploadedFiles(req)), 'Uploaded'),
);

api.delete(
  '/manage/applicants/:id/draft/documents/:docType',
  { ...CAN, summary: 'Removes an uploaded document of the student’s draft', returns: 'Application', params: docDraftParams },
  async ({ res, params }) => ok(res, await documentsService.remove(await draftAccount(panelOf(res), params.id), params.docType), 'Removed'),
);

api.get(
  '/manage/applicants/:id/draft/documents/:docType/file',
  { ...CAN, summary: 'A file of the student’s draft', params: docDraftParams, file: 'application/octet-stream' },
  async ({ res, params }) => {
    const { stream, mimeType, name } = await documentsService.file(await draftAccount(panelOf(res), params.id), params.docType);
    await once(stream, 'readable');
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(name)}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    pipeline(stream, res, () => undefined);
  },
);

api.post(
  '/manage/applicants/:id/draft/submit',
  { ...CAN, status: 201, summary: 'Submits the student’s form', returns: 'registration_id, registration_number and status', params: draftParams, body: submitBody },
  async ({ req, res, params }) => {
    const user = panelOf(res);
    const account = await draftAccount(user, params.id);
    const done = await submit(req, account);
    await audit.record(req, {
      action: 'edp.application.submit_at_centre',
      resource: 'student_account',
      resourceId: account.id,
      actor: actor(user),
    });
    created(res, done, 'The form has been submitted successfully');
  },
);

/* --------------------------------------------------------------------------------------------- self-registration */

const superOnly = (user: PanelUser) => {
  if (!user.isSuper) throw new AppError(403, 'Only the Super Admin can do this', 'NOT_ALLOWED');
  return user;
};

api.get(
  '/manage/settings/registration',
  { auth: 'panel', summary: 'Whether students sign up themselves on the portal', returns: '{ open, updated_at, updated_by }' },
  async ({ res }) => ok(res, await registrationState()),
);

api.put(
  '/manage/settings/registration',
  {
    auth: 'super',
    summary: 'Opens or closes the students’ own sign-up (Super Admin)',
    returns: '{ open, updated_at, updated_by }',
    body: z.object({ open: z.boolean() }).strict(),
  },
  async ({ req, res, body }) => {
    const user = superOnly(panelOf(res));
    await transaction(async (db) => {
      await setRegistration(db, body.open, user.id);
      await audit.inTx(db, req, {
        action: 'edp.settings.registration',
        resource: 'setting',
        resourceId: 'self_registration',
        actor: actor(user),
        details: { open: body.open },
      });
    });
    ok(res, await registrationState(), body.open ? 'Students can register on the portal' : 'Registration is done at the centres');
  },
);
