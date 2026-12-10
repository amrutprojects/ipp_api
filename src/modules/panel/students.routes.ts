import { Readable } from 'node:stream';
import { finalShownAs } from '../../program/final-view';
import type { Request } from 'express';
import { Api } from '../../http/api';
import { one, transaction } from '../../db/pool';
import { AppError } from '../../http/errors';
import { audit } from '../../services/audit';
import { panelOf } from '../../http/auth';
import { ok } from '../../http/respond';
import { XLSX_MIME } from '../../lib/xlsx';
import { applicantsExport } from './applicants-export.service';
import { STUDENT_NOT_FOUND, studentParams } from './common';
import { disposition, send } from './files.service';
import { AUDITOR_APPROVED } from './students.repository';
import { studentListQuery } from './students.schemas';
import { filters, listStudents, student, summary } from './students.service';

export const studentsApi = new Api('Panel: students');
const api = studentsApi;

api.get(
  '/manage/summary',
  {
    auth: 'panel',
    can: ['students.view', 'dashboard.view'],
    summary: "Students of the user's centres per stage, follow-up status and approval (never narrowed by filters)",
    returns: '{ total, counts, stages, follow_ups, approvals }',
  },
  async ({ res }) => ok(res, await summary(panelOf(res).centres, await finalShownAs(panelOf(res)))),
);

api.get(
  '/manage/filters',
  {
    auth: 'panel',
    can: ['students.view', 'dashboard.view', 'batches.view', 'settings.view'],
    summary: "The choices of the student list's filters (centres: the user's)",
    returns: '{ districts, categories, centres, stages }',
  },
  async ({ res }) => ok(res, await filters(panelOf(res).centres, await finalShownAs(panelOf(res)))),
);

api.get(
  '/manage/applicants',
  {
    auth: 'panel',
    can: ['students.view', 'batches.view'],
    summary: "Every portal account of the user's centres, newest first, with its form, approval and latest follow-up",
    returns: 'Applicant[], with meta { page, limit, total, totalPages }',
    query: studentListQuery,
  },
  async ({ res, query }) => {
    const { items, meta } = await listStudents(query, false, panelOf(res));
    ok(res, items, undefined, meta);
  },
);

api.get(
  '/manage/applicants/trash',
  { auth: 'panel', can: 'students.delete', summary: 'Deleted management records', returns: 'Applicant[]', query: studentListQuery },
  async ({ res, query }) => {
    const { items, meta } = await listStudents(query, true, panelOf(res));
    ok(res, items, undefined, meta);
  },
);

api.get(
  '/manage/applicants/export.xlsx',
  {
    auth: 'panel',
    can: 'students.export',
    summary:
      'The student list as an Excel workbook (IPP_All_Applicants_YYYY-MM-DD.xlsx): every student the list shows over all its pages, with the same search, filters and order (page and limit are not used), never the Trash; sheets Applicants, Documents, Verification History (not cleared) and Follow-ups. Batch transfer dates and history clears only with batch_changes.manage. 409 EXPORT_TOO_LARGE when a sheet would pass the rows Excel holds',
    file: XLSX_MIME,
    query: studentListQuery,
  },
  async ({ res, query }) => {
    const { fileName, data } = await applicantsExport(query, panelOf(res));
    await send(res, Readable.from(data), XLSX_MIME, disposition('attachment', fileName));
  },
);

/* Approved by the Auditor once: the record stays, at every later stage and after the final approval too. */
export const APPROVED_NOT_DELETABLE =
  'This application has been approved by the Auditor, so it can no longer be deleted (also at the later approval stages).';

async function setTrashed(id: string, trash: boolean, req: Request, userId: string) {
  await transaction(async (db) => {
    if (trash) {
      const locked = await one<{ approved: boolean }>(
        `SELECT ${AUDITOR_APPROVED} AS approved FROM student_accounts a
         JOIN applications p ON p.account_id = a.id AND p.deleted_at IS NULL WHERE a.id = $1 FOR UPDATE OF a, p`,
        [id],
        db,
      );
      if (locked?.approved) throw AppError.conflict(APPROVED_NOT_DELETABLE, 'APPROVED_NOT_DELETABLE');
    }
    const row = await one<{ id: string }>(
      `UPDATE student_accounts SET manage_deleted_at = ${trash ? 'now()' : 'NULL'}
       WHERE id = $1 AND deleted_at IS NULL AND manage_deleted_at IS ${trash ? 'NULL' : 'NOT NULL'} RETURNING id`,
      [id], db,
    );
    if (!row) throw AppError.notFound(STUDENT_NOT_FOUND);
    await audit.inTx(db, req, { action: trash ? 'STUDENT_TRASHED' : 'STUDENT_RESTORED', resource: 'student_account', resourceId: id, actor: { kind: 'PANEL', id: userId } });
  });
}

api.delete(
  '/manage/applicants/:id',
  { auth: 'panel', can: 'students.delete', scope: { student: 'id' }, summary: 'Move a record to trash (409 APPROVED_NOT_DELETABLE once the Auditor has approved its form)', returns: 'null', params: studentParams, notFound: STUDENT_NOT_FOUND },
  async ({ req, res, params }) => { await setTrashed(params.id, true, req, panelOf(res).id); ok(res, null, 'Record moved to trash'); },
);
api.post(
  '/manage/applicants/:id/restore',
  { auth: 'panel', can: 'students.delete', scope: { student: 'id' }, summary: 'Restore a record from trash', returns: 'null', params: studentParams, notFound: STUDENT_NOT_FOUND },
  async ({ req, res, params }) => { await setTrashed(params.id, false, req, panelOf(res).id); ok(res, null, 'Record restored'); },
);

api.get(
  '/manage/applicants/:id',
  {
    auth: 'panel',
    can: ['students.view', 'batches.view'],
    scope: { student: 'id' },
    summary: 'One student in full, at any stage',
    returns: 'ApplicantDetail',
    params: studentParams,
    notFound: STUDENT_NOT_FOUND,
  },
  async ({ res, params }) => ok(res, await student(params.id, panelOf(res))),
);
