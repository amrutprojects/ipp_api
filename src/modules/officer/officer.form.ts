import { pipeline } from 'node:stream/promises';
import type { Response } from 'express';
import { one, rows, type Db } from '../../db/pool';
import { AppError } from '../../http/errors';
import { aadhaarInFull } from '../panel/common';
import { logger } from '../../lib/logger';
import type { DocumentKind, FieldType, Form, Step } from '../../program/constants';
import { documentChecks, documentList, storedFiles } from '../../program/document-checks';
import { applies, referenceNames, storedForm, viewFields } from '../../program/form';
import { loadProgram, type Program } from '../../program/masters';
import { studentName } from '../../program/student-name';
import { storage } from '../../services/storage';

/*
 * A form of a batch as the officers' screens show it: the fields as the student filled them in, the documents with their
 * checks, and the Auditor's corrections. The Aadhaar number in full, as every login of the panel sees it (panel/common.ts
 * aadhaarInFull).
 */
export interface OfficerForm {
  id: string;
  registration_id: string;
  registration_number: string | null;
  name: string;
  email: string;
  mobile_number: string;
  aadhaar: string | null;
  district: string | null;
  category: string | null;
  centre: string | null;
  technology: string | null;
  submitted_at: Date;
  auditor_approved_at: Date | null;
  auditor_approved_by: string | null;
  /* Why the Auditor approved it (the latest approval); null for one approved before reasons were asked. */
  auditor_approval_reason: string | null;
  fields: { key: string; step: Step; label_en: string; label_mr: string; type: FieldType; text: string }[];
  documents: {
    code: string;
    name: string;
    name_mr: string | null;
    required: boolean;
    kind: DocumentKind;
    file: { name: string; mime: string; size: number; uploaded_at: Date } | null;
    verified: boolean;
    verified_at: Date | null;
    verified_by: string | null;
  }[];
  edits: { at: Date; by: string | null; changes: { key: string; label: string; from: string; to: string }[] }[];
}

/* The Auditor's corrections shown. */
const EDITS = 50;

interface FormData {
  id: string;
  data: Record<string, unknown>;
  aadhaar_enc: Buffer | null;
  aadhaar_last4: string | null;
  registration_code: string;
  registration_number: string | null;
  submitted_at: Date;
  approved_at: Date | null;
  approved_by: string | null;
  approval_reason: string | null;
  full_name: string;
  email: string;
  mobile: string;
}

/* A score as people read it: "72.5%", "8.2 / 10". */
function scoreText(text: string, form: Form): string {
  if (!/^\d+(\.\d+)?$/.test(text)) return text;
  if (form.grading_type === 'PERCENTAGE') return `${text}%`;
  return form.grading_type === 'CGPA' && form.cgpa_scale ? `${text} / ${form.cgpa_scale}` : text;
}

async function formOf(db: Db, program: Program, p: FormData): Promise<OfficerForm> {
  const form = storedForm(program, p.data);
  if (program.field('email')?.isActive) form.email ||= p.email;
  const aadhaar = aadhaarInFull(p);
  const names = await referenceNames(program, form, db);
  const files = await storedFiles(program, p.id, db);
  const check = await documentChecks(p.id, db);
  const edits = await rows<OfficerForm['edits'][number]>(
    `SELECT e.created_at AS at, coalesce(e.actor_name, u.name) AS by, e.changes
     FROM application_edits e LEFT JOIN panel_users u ON u.id = e.panel_user_id
     WHERE e.application_id = $1 ORDER BY e.seq DESC LIMIT ${EDITS}`,
    [p.id],
    db,
  );
  return {
    id: p.id,
    registration_id: p.registration_code,
    registration_number: p.registration_number,
    name: p.full_name,
    email: p.email,
    mobile_number: p.mobile,
    aadhaar,
    district: names.district,
    category: names.caste,
    centre: names.centre,
    technology: names.technology,
    submitted_at: p.submitted_at,
    auditor_approved_at: p.approved_at,
    auditor_approved_by: p.approved_by,
    auditor_approval_reason: p.approved_at ? p.approval_reason : null,
    fields: viewFields(program, form, names, aadhaar)
      .filter((f) => applies(f.key, (key) => form[key] ?? ''))
      .map(({ key, step, label_en, label_mr, type, text }) => ({
        key,
        step,
        label_en,
        label_mr,
        type,
        text: key === 'score' ? scoreText(text, form) : text,
      })),
    documents: documentList(program, files, check).map((d) => ({
      code: d.code,
      name: d.name,
      name_mr: d.name_mr,
      required: d.required,
      kind: d.kind,
      file: d.file && {
        name: d.file.original_name,
        mime: d.file.mime_type,
        size: d.file.size_bytes,
        uploaded_at: d.file.uploaded_at,
      },
      verified: d.verified.verified,
      verified_at: d.verified.at,
      verified_by: d.verified.by,
    })),
    edits,
  };
}

/* One form of a batch as the officers see it: its fields, documents and the Auditor's corrections. */
export async function formOfBatch(db: Db, id: string): Promise<OfficerForm | null> {
  const p = await one<FormData>(
    `SELECT p.id, p.data, p.aadhaar_enc, p.aadhaar_last4, p.registration_code, p.registration_number, p.submitted_at, p.approved_at,
            u.name AS approved_by, ${studentName().full} AS full_name, a.email, a.mobile,
            (SELECT e.reason FROM approval_events e
             WHERE e.application_id = p.id AND e.action = 'APPROVE' AND e.from_stage = 'AUDITOR' AND e.cleared_at IS NULL
             ORDER BY e.seq DESC LIMIT 1) AS approval_reason
     FROM applications p JOIN student_accounts a ON a.id = p.account_id LEFT JOIN panel_users u ON u.id = p.approved_by
     WHERE p.id = $1 AND p.batch_id IS NOT NULL AND p.status = 'SUBMITTED' AND p.deleted_at IS NULL AND a.deleted_at IS NULL`,
    [id],
    db,
  );
  return p && formOf(db, await loadProgram(db), p);
}

const NO_DOCUMENT = 'There is no such document';

/* Sends a document of a form of a batch, as it is stored (the officers' screens open it). */
export async function sendDocument(res: Response, applicationId: string, code: string): Promise<void> {
  const f = await one<{ id: string; storage_key: string; mime_type: string; size_bytes: number }>(
    `SELECT f.id, f.storage_key, f.mime_type, f.size_bytes FROM application_files f
     JOIN applications p ON p.id = f.application_id AND p.deleted_at IS NULL AND p.batch_id IS NOT NULL
     WHERE f.application_id = $1 AND f.document_code = $2`,
    [applicationId, code],
  );
  if (!f) throw AppError.notFound(NO_DOCUMENT);
  if (!(await storage.exists(f.storage_key))) {
    logger.error({ file: f.id, document: code }, 'a stored document is missing');
    throw AppError.notFound(NO_DOCUMENT);
  }
  const body = await storage.read(f.storage_key);
  res.setHeader('Content-Type', f.mime_type);
  res.setHeader('Content-Length', f.size_bytes);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    await pipeline(body, res);
  } catch (err) {
    /* Not the error itself: its text may hold a file's path, with the student's name. */
    const reason = (err as NodeJS.ErrnoException).code ?? 'unknown';
    logger.warn({ reason, requestId: res.locals.requestId as string | undefined }, 'a document was not sent to the end');
  }
}
