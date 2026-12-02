import { rows, transaction } from '../../db/pool';
import { AppError } from '../../http/errors';
import { xlsx, type SheetRow } from '../../lib/xlsx';
import type { DeliveryMode } from '../../program/constants';
import { fieldText, referenceNames } from '../../program/form';
import { loadProgram } from '../../program/masters';
import { findBatch } from './batches.repository';
import { aadhaarMasked, formOf, type Application } from './common';

/*
 * A batch as an Excel workbook (GET /manage/batches/:id/export.xlsx): its saved details, then one row per student of it, at
 * any approval stage. The columns follow Masters → Form fields as they are at the moment of the export: every active field,
 * and a switched-off one only when a student of this batch answered it, each under its current label and in its order. Answers
 * are found by the field's key, so a renamed field keeps them. Then a column per document (Masters → Documents: the ones
 * asked for now, and any other one a student of this batch uploaded): Yes when the student's upload is there, else No.
 * Values read as the student's page shows them (names of choices, the Aadhaar number masked); a missing one is "-". Nothing is
 * written: the whole export is one read-only snapshot.
 */

const DELIVERY_MODE: Record<DeliveryMode, string> = { OFFLINE: 'Offline (classroom)', ONLINE: 'Online', BLENDED: 'Blended' };
const MISSING = '-';
const STUDENTS_TITLE = 'Students in this batch';

type Member = Application & { email: string };

/* A day as the batch page shows it: DD/MM/YYYY. */
const day = (iso: string | null) => {
  const m = iso ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso) : null;
  return m ? `${m[3]}/${m[2]}/${m[1]}` : (iso ?? MISSING);
};

/* The batch's name as a file name (characters no file system takes are replaced). */
const fileNameOf = (name: string, code: string) =>
  `${
    name
      .replace(/[\\/:*?"<>|\p{Cc}]+/gu, '_')
      .replace(/[. ]+$/, '')
      .trim() || code
  }.xlsx`;

/* Columns as wide as their longest text, within limits. */
const widthsOf = (sheet: SheetRow[], summaryRows: number) => {
  const widths: number[] = [];
  sheet.forEach((row, r) =>
    row.cells.forEach((v, c) => {
      /* A value of the summary does not widen the student's column under it. */
      const len = r < summaryRows && c > 0 ? 0 : [...(v ?? '')].length;
      widths[c] = Math.max(widths[c] ?? 10, Math.min(len + 2, 50));
    }),
  );
  return widths;
};

export async function batchExport(id: string): Promise<{ fileName: string; data: Buffer }> {
  const { batch: b, program, members, uploaded, texts } = await transaction(async (db) => {
    /* One snapshot of the batch, its students and the masters; refused by the database if anything were written. */
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const batch = await findBatch(id, db);
    if (!batch) throw AppError.notFound('Batch not found');
    /* Read for this export, never kept: a field switched on, off or renamed shows at once. */
    const program = await loadProgram(db);
    /* The students of the batch exactly as its page lists them (batches.repository findMembers). */
    const members = await rows<Member>(
      `SELECT p.id, p.status, p.data, p.aadhaar_enc, p.aadhaar_last4, p.basic_completed_at, p.main_completed_at, p.submitted_at,
              p.registration_code, p.registration_number, p.approval_stage, p.batch_id, a.email
       FROM applications p JOIN student_accounts a ON a.id = p.account_id AND a.deleted_at IS NULL
       WHERE p.batch_id = $1 AND p.deleted_at IS NULL ORDER BY a.first_name, a.last_name, a.id`,
      [id],
      db,
    );
    /* The upload records themselves (application_files): only which document each one is for. */
    const files = await rows<{ application_id: string; document_code: string }>(
      `SELECT application_id, document_code FROM application_files WHERE application_id = ANY($1::uuid[])`,
      [members.map((m) => m.id)],
      db,
    );
    /* Each student's answers as their page shows them (students.service: student), by field key. */
    const texts: Map<string, string>[] = [];
    for (const m of members) {
      const form = formOf(m, program);
      if (program.field('email')?.isActive) form.email ||= m.email;
      const names = await referenceNames(program, form, db);
      const masked = aadhaarMasked(m);
      texts.push(new Map(program.fields.map((f) => [f.key, fieldText(program, f, form, names, masked).trim()])));
    }
    const uploaded = new Map<string, Set<string>>();
    for (const f of files) uploaded.set(f.application_id, (uploaded.get(f.application_id) ?? new Set()).add(f.document_code));
    return { batch, program, members, uploaded, texts };
  });

  /* Every active field, and a switched-off one some student of this batch answered; in the form's order. */
  const fields = program.fields.filter((f) => (f.isActive && !f.isDeleted) || texts.some((t) => t.get(f.key)));
  /* The documents asked for now, and any other one a student of this batch uploaded; in the documents' order. */
  const order = program.documentOrder();
  const codes = new Set([...program.documents().map((d) => d.code), ...[...uploaded.values()].flatMap((s) => [...s])]);
  const documents = [...codes]
    .flatMap((c) => program.document(c) ?? [])
    .sort((x, y) => (order.get(x.code) ?? 0) - (order.get(y.code) ?? 0));

  const summary: [string, string][] = [
    ['Batch name', b.name],
    ['Centre', b.centre_code ? `${b.centre_name} (${b.centre_code})` : b.centre_name],
    ['Start date', day(b.start_date)],
    ['End date', day(b.end_date)],
    ['Delivery mode', DELIVERY_MODE[b.delivery_mode] ?? b.delivery_mode],
    ['Technology', b.technology_name ? `${b.technology_name} (${b.technology_code})` : MISSING],
    ['Total students in this batch', String(members.length)],
  ];
  const sheet: SheetRow[] = [
    ...summary.map(([label, value]) => ({ cells: [label, value] })),
    { cells: [] },
    { cells: [STUDENTS_TITLE], bold: true },
    { cells: ['Sr. No.', 'Registration ID', ...fields.map((f) => f.labelEn), ...documents.map((d) => d.nameEn)], bold: true },
    ...members.map((m, i) => ({
      cells: [
        String(i + 1),
        m.registration_code ?? MISSING,
        ...fields.map((f) => texts[i]!.get(f.key) || MISSING),
        ...documents.map((d) => (uploaded.get(m.id)?.has(d.code) ? 'Yes' : 'No')),
      ],
    })),
  ];
  return { fileName: fileNameOf(b.name, b.code), data: await xlsx('Batch', sheet, widthsOf(sheet, summary.length)) };
}
