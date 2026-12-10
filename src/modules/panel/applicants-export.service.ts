import { finalShownAs, type FinalShownAs } from '../../program/final-view';
import { env } from '../../config/env';
import { rows, transaction, type Db } from '../../db/pool';
import { can, type PanelUser } from '../../http/auth';
import { AppError } from '../../http/errors';
import { today } from '../../lib/dates';
import { SHEET_MAX_ROWS, xlsxBook, type Sheet, type SheetRow } from '../../lib/xlsx';
import { STAGE_NAME, STAGE_STATUS, STAGES, type MoveAction, type StagePoint } from '../../program/constants';
import { fieldText, namesOf } from '../../program/form';
import { loadProgram, type Program, type ProgramDocument } from '../../program/masters';
import { aadhaarMasked, formOf, type Application } from './common';
import { statusName } from './follow-ups.service';
import { allStudents, type ScopedListQuery, type StudentRow } from './students.repository';
import type { StudentListQuery } from './students.schemas';

/*
 * The student list as an Excel workbook (GET /manage/applicants/export.xlsx): every student the list shows over all its pages
 * with the same search, filters and order, each once; never the Trash. Four sheets:
 *  - Applicants: one row per student: the registration fields (Masters → Form fields: every active field, and a switched-off one
 *    an exported student answered, under its current label and in its order, read as the student's page shows them, the
 *    Aadhaar number masked), then how far the form got and where its approval is, and the latest follow-up.
 *  - Documents: per student, every document asked for now (Masters → Documents) and any other one the student uploaded: whether
 *    it is uploaded, whether the Auditor verified it, when and by whom. Never a file's name, address, path or content.
 *  - Verification History: every recorded check of a document (the audit log), approval, rejection and return to the candidate
 *    that is not cleared (Clear History hides it on every screen, so here too), oldest first; for an ADMIN also when the history
 *    was cleared, as the student's page shows an ADMIN only.
 *  - Follow-ups: every follow-up of each student, oldest first.
 * The change of a student's batch (batch transfers) is an ADMIN's to see only: a VIEWER's export leaves its date out.
 * Values are what is saved; a missing one is "-". Every cell is text: leading zeros, 0, Marathi stay as they are, and nothing
 * is read as a formula. Nothing is written: the whole export is one read-only snapshot.
 */

const MISSING = '-';
const MAX_WIDTH = 50;

/* ------------------------------------------------------------------------------------------------------------- formats */

const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: env.APP_TIMEZONE,
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
/* A moment where the program is run (Asia/Kolkata): its day DD/MM/YYYY and its time HH:MM. */
function partsOf(at: Date) {
  const p = Object.fromEntries(clock.formatToParts(at).map((x) => [x.type, x.value]));
  return { day: `${p.day}/${p.month}/${p.year}`, time: `${p.hour}:${p.minute}` };
}
const dateTime = (at: Date | null) => (at ? `${partsOf(at).day} ${partsOf(at).time}` : MISSING);
const dayOf = (at: Date | null) => (at ? partsOf(at).day : MISSING);
const timeOf = (at: Date | null) => (at ? partsOf(at).time : MISSING);
/* A date the form keeps as YYYY-MM-DD, as the other dates of the workbook read: DD/MM/YYYY. */
const formDay = (v: string) => v.replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$3/$2/$1');
const text = (v: string | null | undefined) => (v === null || v === undefined || v.trim() === '' ? MISSING : v);
const yesNo = (v: boolean) => (v ? 'Yes' : 'No');

/* ---------------------------------------------------------------------------------------------------------------- data */

interface FormRow extends Application {
  account_id: string;
  first_name: string;
  last_name: string;
  documents_verified_at: Date | null;
  documents_verified_by: string | null;
}
interface FileRow {
  application_id: string;
  document_code: string;
  uploaded_at: Date;
}
interface CheckRow {
  application_id: string;
  document_code: string;
  verified_at: Date;
  by: string | null;
}
interface AuditRow {
  account_id: string;
  action: string;
  details: { applicationId?: string; document?: string; documents?: { document?: string }[] } | null;
  actor_kind: string;
  by: string | null;
  created_at: Date;
}
interface EventRow {
  application_id: string;
  action: MoveAction;
  from_stage: StagePoint;
  to_stage: StagePoint;
  reason: string | null;
  by: string | null;
  role: string | null;
  created_at: Date;
}
interface ReturnRow {
  application_id: string;
  reason: string;
  by: string | null;
  created_at: Date;
  resubmitted_at: Date | null;
}
interface ClearRow {
  application_id: string;
  by: string | null;
  created_at: Date;
}
interface FollowUpRow {
  account_id: string;
  label: string;
  note: string | null;
  by: string | null;
  created_at: Date;
}

const groupBy = <T>(list: T[], key: (x: T) => string) => {
  const map = new Map<string, T[]>();
  for (const x of list) map.set(key(x), [...(map.get(key(x)) ?? []), x]);
  return map;
};

/* Everything the workbook shows, read in one snapshot: a query per kind of record, never one per student. */
async function snapshot(db: Db, q: ScopedListQuery, admin: boolean) {
  const students = await allStudents(q, db);
  const accounts = students.map((s) => s.id);
  const forms = await rows<FormRow>(
    `SELECT p.id, a.id AS account_id, p.status, p.data, p.aadhaar_enc, p.aadhaar_last4, p.basic_completed_at, p.main_completed_at,
            p.submitted_at, p.registration_code, p.registration_number, p.approval_stage, p.batch_id, a.first_name, a.last_name,
            p.documents_verified_at, dv.name AS documents_verified_by
     FROM student_accounts a
     LEFT JOIN applications p ON p.account_id = a.id AND p.deleted_at IS NULL
     LEFT JOIN panel_users dv ON dv.id = p.documents_verified_by
     WHERE a.id = ANY($1::uuid[])`,
    [accounts],
    db,
  );
  const ids = forms.flatMap((f) => (f.id ? [f.id] : []));
  const [program, places, files, checks, audits, events, returns, clears, transfers, followUps] = await Promise.all([
    loadProgram(db),
    rows<{ kind: 'centre' | 'district'; id: string; name: string }>(
      `SELECT 'centre' AS kind, id::text, name FROM centres UNION ALL SELECT 'district', id::text, name FROM districts`,
      [],
      db,
    ),
    rows<FileRow>(
      `SELECT application_id, document_code, uploaded_at FROM application_files WHERE application_id = ANY($1::uuid[])`,
      [ids],
      db,
    ),
    rows<CheckRow>(
      `SELECT k.application_id, k.document_code, k.verified_at, u.name AS by
       FROM document_checks k LEFT JOIN panel_users u ON u.id = k.verified_by WHERE k.application_id = ANY($1::uuid[])`,
      [ids],
      db,
    ),
    /* The checks of documents as they were made, and documents replaced (which takes their check back). */
    rows<AuditRow>(
      `SELECT l.resource_id AS account_id, l.action, l.details, l.actor_kind, u.name AS by, l.created_at
       FROM audit_logs l LEFT JOIN panel_users u ON u.id = l.actor_id AND l.actor_kind = 'PANEL'
       WHERE l.resource = 'student_account' AND l.resource_id = ANY($1::text[])
         AND l.action IN ('edp.document.verify', 'edp.document.unverify', 'edp.application.documents')
       ORDER BY l.created_at, l.id`,
      [accounts],
      db,
    ),
    rows<EventRow>(
      `SELECT e.application_id, e.action, e.from_stage, e.to_stage, e.reason, coalesce(e.actor_name, u.name) AS by,
              e.actor_role AS role, e.created_at
       FROM approval_events e LEFT JOIN panel_users u ON u.id = e.panel_user_id
       WHERE e.application_id = ANY($1::uuid[]) AND e.cleared_at IS NULL ORDER BY e.seq`,
      [ids],
      db,
    ),
    rows<ReturnRow>(
      `SELECT r.application_id, r.reason, coalesce(r.actor_name, u.name) AS by, r.created_at, r.resubmitted_at
       FROM application_returns r LEFT JOIN panel_users u ON u.id = r.panel_user_id
       WHERE r.application_id = ANY($1::uuid[]) AND r.cleared_at IS NULL ORDER BY r.seq`,
      [ids],
      db,
    ),
    admin
      ? rows<ClearRow>(
          `SELECT application_id, actor_name AS by, created_at FROM history_clears WHERE application_id = ANY($1::uuid[]) ORDER BY seq`,
          [ids],
          db,
        )
      : Promise.resolve([] as ClearRow[]),
    /* The latest move of each student into the batch they are in now (Change Batch). */
    rows<{ application_id: string; created_at: Date }>(
      `SELECT DISTINCT ON (t.application_id) t.application_id, t.created_at
       FROM batch_transfers t JOIN applications p ON p.id = t.application_id AND p.batch_id = t.to_batch_id
       WHERE t.application_id = ANY($1::uuid[]) ORDER BY t.application_id, t.seq DESC`,
      [ids],
      db,
    ),
    rows<FollowUpRow>(
      `SELECT f.account_id, ${statusName('f.status')} AS label, f.note, u.name AS by, f.created_at
       FROM follow_ups f LEFT JOIN panel_users u ON u.id = f.panel_user_id
       WHERE f.account_id = ANY($1::uuid[]) ORDER BY f.seq`,
      [accounts],
      db,
    ),
  ]);
  return {
    students,
    program,
    forms: new Map(forms.map((f) => [f.account_id, f])),
    centres: new Map(places.filter((p) => p.kind === 'centre').map((p) => [p.id, p.name])),
    districts: new Map(places.filter((p) => p.kind === 'district').map((p) => [p.id, p.name])),
    files: groupBy(files, (f) => f.application_id),
    checks: groupBy(checks, (c) => c.application_id),
    audits: groupBy(audits, (a) => a.account_id),
    events: groupBy(events, (e) => e.application_id),
    returns: groupBy(returns, (r) => r.application_id),
    clears: groupBy(clears, (c) => c.application_id),
    transfers: new Map(transfers.map((t) => [t.application_id, t.created_at])),
    followUps: groupBy(followUps, (f) => f.account_id),
  };
}
type Snapshot = Awaited<ReturnType<typeof snapshot>>;

/* The snapshot as a user without "Final approved candidates: View" sees it: no final approval in it. */
function shownSnapshot(data: Snapshot, as: FinalShownAs): Snapshot {
  if (as === 'APPROVED') return data;
  return {
    ...data,
    students: data.students.map((s) =>
      s.approval_stage === 'APPROVED' ? { ...s, approval_stage: as, final_verified: false } : s,
    ),
    events: new Map([...data.events].map(([id, list]) => [id, list.filter((e) => e.to_stage !== 'APPROVED')])),
  };
}

/* -------------------------------------------------------------------------------------------------------------- stages */

/* Where a submitted form is (the list's "Stage of application"): with the Auditor, back with them, the candidate, or a stage. */
function approvalPlace(s: StudentRow): string {
  if (s.status !== 'SUBMITTED') return MISSING;
  if (s.approval_stage) return STAGE_STATUS[s.approval_stage];
  if (s.returned_at) return 'Sent back to the candidate';
  return s.batch_id ? 'Sent back to the Auditor' : 'Submitted: with the Auditor';
}
/* The status a form has at a point of the approval. */
const statusAt = (point: StagePoint, arriving: boolean) =>
  point === 'AUDITOR' ? (arriving ? 'Sent back to the Auditor' : 'Submitted: with the Auditor') : STAGE_STATUS[point];
/* As the approval history on the student's page tells a move. */
const moveText = (e: EventRow) => {
  const from = STAGE_NAME[e.from_stage];
  if (e.action === 'REJECT') return `Rejected by ${from}`;
  if (e.action === 'MOVE') return `Moved from ${from}`;
  return e.from_stage === 'BATCH' ? 'Put into a batch' : `Approved by ${from}`;
};
const byWithRole = (by: string | null, role: string | null) => (by ? (role ? `${by} (${role})` : by) : MISSING);

/* ---------------------------------------------------------------------------------------------------------------- sheets */

/* The documents shown for a student: the ones asked for now, then any other one they uploaded; in the documents' order. */
function documentsOf(program: Program, uploaded: Set<string>): ProgramDocument[] {
  const order = program.documentOrder();
  const codes = new Set([...program.documents().map((d) => d.code), ...uploaded]);
  return [...codes]
    .flatMap((c) => program.document(c) ?? [])
    .sort((x, y) => (order.get(x.code) ?? 0) - (order.get(y.code) ?? 0));
}

/* Columns as wide as their longest text, within limits. */
function widthsOf(rowsOf: SheetRow[]): number[] {
  const widths: number[] = [];
  for (const row of rowsOf)
    row.cells.forEach((v, c) => {
      widths[c] = Math.max(widths[c] ?? 10, Math.min([...(v ?? '')].length + 2, MAX_WIDTH));
    });
  return widths;
}
const sheet = (name: string, header: string[], body: string[][]): Sheet => {
  const all: SheetRow[] = [{ cells: header, bold: true }, ...body.map((cells) => ({ cells }))];
  return { name, rows: all, widths: widthsOf(all), header: true };
};

function workbook(data: Snapshot, admin: boolean): Sheet[] {
  const { program } = data;
  /* Each student's answers as their page shows them, by field key; the account's name, e-mail and mobile when the form has none. */
  const texts = data.students.map((s) => {
    const p = data.forms.get(s.id);
    const form = formOf(p?.id ? p : null, program);
    form.first_name ||= p?.first_name ?? '';
    form.last_name ||= p?.last_name ?? '';
    form.email ||= s.email;
    form.mobile_number ||= s.mobile;
    const names = namesOf(program, form, {
      centre: data.centres.get((form.centre_id ?? '').toLowerCase()) ?? null,
      district: data.districts.get((form.district_id ?? '').toLowerCase()) ?? null,
    });
    const masked = aadhaarMasked(p?.id ? p : null);
    return new Map(
      program.fields.map((f) => {
        const v = fieldText(program, f, form, names, masked).trim();
        return [f.key, f.type === 'DATE' ? formDay(v) : v];
      }),
    );
  });
  /* Every active field, and a switched-off one some exported student answered; in the form's order. */
  const fields = program.fields.filter((f) => (f.isActive && !f.isDeleted) || texts.some((t) => t.get(f.key)));

  const applicants: string[][] = [];
  const documents: string[][] = [];
  const history: string[][] = [];
  const followUps: string[][] = [];
  data.students.forEach((s, i) => {
    const p = data.forms.get(s.id);
    const app = p?.id ?? null;
    const who = [text(s.registration_code), text(s.full_name)];
    const events = (app && data.events.get(app)) || [];
    const final = s.approval_stage === 'APPROVED' ? [...events].reverse().find((e) => e.to_stage === 'APPROVED') : undefined;
    /* Put into the batch it is in: by Change Batch (an ADMIN's to see), else when it was put into a batch. */
    const putIn = [...events].reverse().find((e) => e.from_stage === 'BATCH')?.created_at ?? null;
    const moved = (app && data.transfers.get(app)) || null;
    const assigned = !s.batch_id ? null : moved && (!putIn || moved > putIn) ? (admin ? moved : null) : putIn;
    const fus = data.followUps.get(s.id) ?? [];
    const last = fus.at(-1);

    applicants.push([
      String(i + 1),
      text(s.registration_code),
      ...fields.map((f) => text(texts[i]!.get(f.key))),
      dateTime(s.created_at),
      s.verified_at ? 'Verified' : 'Not verified',
      dateTime(s.verified_at),
      dateTime(s.last_login_at),
      s.basic_completed_at ? 'Completed' : 'Not completed',
      dateTime(s.basic_completed_at),
      s.main_completed_at ? 'Completed' : 'Not completed',
      dateTime(s.main_completed_at),
      s.status === 'SUBMITTED' ? 'Submitted' : 'Not submitted',
      dateTime(s.submitted_at),
      STAGES[s.stage],
      approvalPlace(s),
      dateTime(s.status === 'SUBMITTED' ? s.stage_updated_at : null),
      text(s.approved_by_name),
      dateTime(s.approved_at),
      String(s.uploaded ?? 0),
      String(s.verified ?? 0),
      yesNo(s.documents_verified),
      text(p?.documents_verified_by),
      dateTime(p?.documents_verified_at ?? null),
      s.final_verified ? 'Verified' : 'Not verified',
      final ? byWithRole(final.by, final.role) : MISSING,
      dateTime(final?.created_at ?? null),
      text(s.batch_name),
      text(s.batch_district),
      dateTime(assigned),
      text(s.follow_up_label ?? s.follow_up_status),
      dateTime(last?.created_at ?? null),
      text(last?.by),
      text(last?.note),
      String(fus.length),
      dateTime(s.last_activity_at),
    ]);

    /* Documents. */
    const files = new Map(((app && data.files.get(app)) || []).map((f) => [f.document_code, f]));
    const checks = new Map(((app && data.checks.get(app)) || []).map((c) => [c.document_code, c]));
    for (const d of documentsOf(program, new Set(files.keys()))) {
      const file = files.get(d.code);
      const check = file ? checks.get(d.code) : undefined;
      documents.push([
        ...who,
        d.nameEn,
        d.required ? 'Mandatory' : 'Optional',
        yesNo(!!file),
        file ? (check ? 'Verified' : 'Not verified') : MISSING,
        dateTime(file?.uploaded_at ?? null),
        text(check?.by),
        dateTime(check?.verified_at ?? null),
      ]);
    }

    /* Verification history: [when, cells], told in order. */
    const told: [Date, string[]][] = [];
    const row = (at: Date, stage: string, action: string, doc: string, from: string, to: string, by: string, remarks: string) =>
      told.push([at, [...who, stage, action, doc, from, to, by, dateTime(at), text(remarks)]]);
    const audited = new Set<string>();
    for (const a of (app && data.audits.get(s.id)) || []) {
      if (a.details?.applicationId !== app) continue;
      const by = a.actor_kind === 'STUDENT' ? 'Candidate' : text(a.by);
      if (a.action === 'edp.application.documents') {
        for (const d of a.details?.documents ?? []) {
          if (!d.document) continue;
          audited.add(d.document);
          row(a.created_at, 'Document verification', 'Document replaced: its verification taken back', program.documentName(d.document), MISSING, 'Not verified', by, MISSING);
        }
        continue;
      }
      const code = a.details?.document;
      if (!code) continue;
      audited.add(code);
      const verified = a.action === 'edp.document.verify';
      row(
        a.created_at,
        'Document verification',
        verified ? 'Document verified' : 'Document verification taken back',
        program.documentName(code),
        verified ? 'Not verified' : 'Verified',
        verified ? 'Verified' : 'Not verified',
        by,
        MISSING,
      );
    }
    /* A check with no record of it in the audit log (brought in from the earlier system): as it is saved. */
    for (const c of checks.values())
      if (!audited.has(c.document_code))
        row(c.verified_at, 'Document verification', 'Document verified', program.documentName(c.document_code), MISSING, 'Verified', text(c.by), MISSING);
    for (const e of events)
      row(
        e.created_at,
        STAGE_NAME[e.from_stage],
        moveText(e),
        MISSING,
        statusAt(e.from_stage, false),
        statusAt(e.to_stage, true),
        byWithRole(e.by, e.role),
        text(e.reason),
      );
    for (const r of (app && data.returns.get(app)) || []) {
      row(r.created_at, STAGE_NAME.AUDITOR, 'Sent back to the candidate', MISSING, 'Submitted: with the Auditor', 'Sent back to the candidate', text(r.by), r.reason);
      if (r.resubmitted_at)
        row(r.resubmitted_at, 'Candidate', 'Resubmitted by the candidate', MISSING, 'Sent back to the candidate', 'Submitted: with the Auditor', 'Candidate', MISSING);
    }
    for (const c of (app && data.clears.get(app)) || [])
      row(c.created_at, STAGE_NAME.AUDITOR, 'Approval history cleared', MISSING, MISSING, MISSING, text(c.by), MISSING);
    /* Oldest first; the same moment keeps the order above (stable sort). */
    told.sort((x, y) => x[0].getTime() - y[0].getTime());
    history.push(...told.map(([, cells]) => cells));

    /* Follow-ups, oldest first. */
    for (const f of fus) followUps.push([...who, f.label, dayOf(f.created_at), timeOf(f.created_at), text(f.note), text(f.by)]);
  });

  const identity = ['Applicant Registration ID', 'Applicant Name'];
  return [
    sheet(
      'Applicants',
      [
        'Sr. No.',
        'Registration ID',
        ...fields.map((f) => f.labelEn),
        'Account Created Date',
        'OTP Verification Status',
        'OTP Verified Date',
        'Last Login',
        'Step 1 Completion Status',
        'Step 1 Completion Date',
        'Step 2 Completion Status',
        'Step 2 Completion Date',
        'Form Submission Status',
        'Form Submission Date',
        'Current Application Stage',
        'Current Verification Stage',
        'Verification Stage Updated Date',
        'Approved by Auditor',
        'Auditor Approval Date',
        'Documents Uploaded',
        'Documents Verified',
        'All Documents Verified',
        'All Documents Verified By',
        'All Documents Verified Date',
        'Final Verification Status',
        'Final Verified By',
        'Final Verification Date',
        'Batch Name',
        'Batch District',
        'Batch Assignment Date',
        'Follow-up Status',
        'Last Follow-up Date',
        'Last Follow-up By',
        'Last Follow-up Notes',
        'Total Follow-ups',
        'Last Activity',
      ],
      applicants,
    ),
    sheet(
      'Documents',
      [
        ...identity,
        'Document Name',
        'Mandatory / Optional',
        'Upload Status',
        'Verification Status',
        'Uploaded Date',
        'Verified By',
        'Verified Date',
      ],
      documents,
    ),
    sheet(
      'Verification History',
      [
        ...identity,
        'Verification Stage',
        'Verification Action',
        'Document Name',
        'Previous Status',
        'New Status',
        'Verified By',
        'Verification Date',
        'Remarks',
      ],
      history,
    ),
    sheet(
      'Follow-ups',
      [...identity, 'Follow-up Status', 'Follow-up Date', 'Follow-up Time', 'Follow-up Notes', 'Created By'],
      followUps,
    ),
  ];
}

export const TOO_MANY_ROWS = 'There are more rows than one Excel sheet can hold. Narrow the filters and export again.';

/* The workbook of the list as `user` may see it, with its file name (IPP_All_Applicants_YYYY-MM-DD.xlsx, the day here). */
export async function applicantsExport(q: StudentListQuery, user: PanelUser): Promise<{ fileName: string; data: Buffer }> {
  /* Batch changes and history clears: only for those who may make them. */
  const admin = can(user, 'batch_changes.manage');
  /* The final approval only for those who see it (program/final-view.ts): else as still with the last officer. */
  const as = await finalShownAs(user);
  const data = await transaction(async (db) => {
    /* One snapshot of every record; refused by the database if anything were written. */
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const final = as === 'APPROVED' ? q.final : undefined;
    return shownSnapshot(await snapshot(db, { ...q, final, centres: user.centres, finalAs: as }, admin), as);
  });
  const sheets = workbook(data, admin);
  if (sheets.some((s) => s.rows.length > SHEET_MAX_ROWS)) throw AppError.conflict(TOO_MANY_ROWS, 'EXPORT_TOO_LARGE');
  return { fileName: `IPP_All_Applicants_${today()}.xlsx`, data: await xlsxBook(sheets) };
}
