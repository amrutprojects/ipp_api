import { one, pool, rows } from '../../db/pool';
import { fatherNameOf } from '../../program/account-details';
import { openReturn } from '../../program/returns';
import { can, type PanelUser } from '../../http/auth';
import type { Centres } from '../../program/scope';
import { pageMeta } from '../../lib/paging';
import {
  activeRejection,
  APPROVAL_COLUMNS,
  APPROVAL_JOINS,
  approvalDto,
  approvalHistory,
  historyClearsOf,
  type ApprovalRow,
} from '../../program/approval';
import {
  APPLICATION_STAGES,
  HIDDEN_STAGES,
  APPROVAL_FILTERS,
  FOLLOW_UP_KIND,
  STAGES,
  type ApprovalFilter,
  type FollowUpStatus,
  type Form,
  type Stage,
} from '../../program/constants';
import { allVerified, documentChecks, documentList, storedFiles } from '../../program/document-checks';
import { filterChoices, filterDto, type EducationalStatus } from '../../program/filters';
import { referenceNames, viewFields } from '../../program/form';
import { loadProgram, shownName, type Program } from '../../program/masters';
import {
  aadhaarInFull,
  applicationOf,
  canEdit,
  formOf,
  lockedFields,
  studentAccount,
  type Account,
  type Application,
  type EditChange,
} from './common';
import { finalShownAs, shownApproval, shownHistory, shownStage, type FinalShownAs } from '../../program/final-view';
import { technologyCodesOf } from '../masters/technologies.service';
import { followUpDto } from './follow-ups.service';
import { executionStatus } from './batches.service';
import { countStudents, findStudents, type StudentRow } from './students.repository';
import type { StudentListQuery } from './students.schemas';

/*
 * The list's student in a batch: the batch's execution status too (Batch Created … Batch Ended, by the rule of the Batches
 * list), for the badge beside the name. Read only.
 */
function withBatchStatus<T extends ReturnType<typeof approvalDto>>(a: T, r: StudentRow): T {
  if (!a.batch) return a;
  const execution = executionStatus(
    { start_date: r.batch_start_date, end_date: r.batch_end_date, started_at: r.batch_started_at, ended_at: r.batch_ended_at },
    r.batch_ready,
  );
  return { ...a, batch: { ...a.batch, execution } };
}

/* What the Auditor sees of the students: the counts, the list with its filters, and one student in full. */

const zeros = <T extends string>(keys: readonly T[]) => Object.fromEntries(keys.map((k) => [k, 0])) as Record<T, number>;
const keysOf = <T extends string>(of: Record<T, string>) => Object.keys(of) as T[];

/*
 * Students per stage, per current follow-up status (NONE = not followed up yet; every status of the list that is not
 * deleted, and any other one a student has) and per approval; never narrowed by the list's filters. With an Educational Status
 * (the Centre Auditor's dashboard), only the forms that have it.
 */
export async function summary(centres: Centres, as: FinalShownAs = 'APPROVED', educational?: EducationalStatus) {
  const counts = zeros<Stage>(keysOf(STAGES));
  const followUps = zeros<FollowUpStatus>(['NONE', ...(await followUpChoices()).map((s) => s.code)]);
  /* AWAITING = submitted, with the Auditor; RETURNED = of those, sent back. */
  const approvals = zeros<ApprovalFilter>(APPROVAL_FILTERS);
  let total = 0;
  for (const r of await countStudents(centres, educational)) {
    total += r.n;
    counts[r.stage] += r.n;
    followUps[r.follow_up] = (followUps[r.follow_up] ?? 0) + r.n;
    /* Final approved: counted where this user sees them (program/final-view.ts). */
    if (r.approval) approvals[shownStage(r.approval, as)] += r.n;
    if (r.approval === 'RETURNED') approvals.AWAITING += r.n;
  }
  const stages = keysOf(STAGES)
    .filter((code) => !HIDDEN_STAGES.includes(code))
    .map((code) => ({ code, label: STAGES[code], count: counts[code] }));
  return { total, counts, stages, follow_ups: followUps, approvals };
}

/* Every follow-up status that is not deleted, in order: also a switched-off one (students may still have it). */
const followUpChoices = () =>
  rows<{ code: string; label: string }>(
    `SELECT code, name_en AS label FROM program_options WHERE kind = $1 AND deleted_at IS NULL ORDER BY display_order, lower(name_en), id`,
    [FOLLOW_UP_KIND],
  );

/*
 * The choices of the list's filters; a caste that is switched off is one too (forms may hold it). Technologies: only those of
 * the user's centres (every one for a user of every centre), so a centre never sees another centre's.
 */
export async function filters(centres: Centres, as: FinalShownAs = 'APPROVED') {
  const [choices, program, followUps, own] = await Promise.all([
    filterChoices(centres),
    loadProgram(),
    followUpChoices(),
    technologyCodesOf(centres),
  ]);
  /* Two of the user's centres may each have a technology of the same name: then its code tells them apart ("… (T14)"). */
  const techs = program.allOf('TECHNOLOGY').filter((o) => own === null || own.includes(o.code));
  const named = (o: (typeof techs)[number]) => shownName(o).toLowerCase();
  const repeated = (o: (typeof techs)[number]) => techs.filter((t) => named(t) === named(o)).length > 1;
  return {
    ...choices,
    categories: program.allOf('CASTE').map((o) => ({ id: o.id, name: shownName(o) })),
    /* Also a switched-off one, as for categories. */
    genders: program.allOf('GENDER').map((o) => ({ id: o.id, name: shownName(o) })),
    /* Also a switched-off one: forms that chose it can still be found. */
    technologies: techs.map((o) => ({ id: o.id, name: repeated(o) ? `${shownName(o)} (${o.code})` : shownName(o) })),
    stages: keysOf(APPLICATION_STAGES)
      .filter((code) => (as === 'APPROVED' || code !== 'APPROVED') && !HIDDEN_STAGES.includes(code))
      .map((code) => ({ code, label: APPLICATION_STAGES[code] })),
    follow_ups: followUps,
  };
}

export async function listStudents(q: StudentListQuery, trash: boolean, user: PanelUser) {
  const as = await finalShownAs(user);
  /* The "Final verification" filter only for those who see final approval. */
  const final = as === 'APPROVED' ? q.final : undefined;
  const { items, total } = await findStudents({ ...q, final, centres: user.centres, finalAs: as }, trash);
  return {
    items: items.map((r) => {
      const documents = { uploaded: r.uploaded, verified: r.verified };
      return {
        id: r.id,
        name: r.full_name,
        email: r.email,
        mobile_number: r.mobile,
        stage: r.stage,
        stage_label: STAGES[r.stage],
        account_created_at: r.created_at,
        otp_verified_at: r.verified_at,
        last_login_at: r.last_login_at,
        basic_completed_at: r.basic_completed_at,
        main_completed_at: r.main_completed_at,
        submitted_at: r.submitted_at,
        registration_id: r.registration_code,
        registration_number: r.registration_number,
        ...filterDto(r),
        final_verified: as === 'APPROVED' && r.final_verified,
        centre_id: r.centre_id,
        documents,
        /* The student's own last activity; what the panel changes does not count. */
        last_activity_at: r.last_activity_at,
        follow_up: r.follow_up_status
          ? followUpDto({
              status: r.follow_up_status,
              status_label: r.follow_up_label ?? r.follow_up_status,
              note: r.follow_up_note,
              created_at: r.follow_up_at!,
              by: r.follow_up_by,
            })
          : null,
        /* Submitted, with the Auditor (not sent back to the candidate), every uploaded document verified. */
        can_approve: r.status === 'SUBMITTED' && !r.approval_stage && !r.returned_at && allVerified(documents),
        /* Sent back to the candidate to correct, not resubmitted yet (program/returns). */
        returned_at: r.returned_at,
        /* Not once the Auditor has approved the form (DELETE /manage/applicants/:id refuses it too). */
        can_delete: !r.auditor_approved,
        /* Approved and in no batch. */
        can_batch: r.approval_stage === 'BATCH' && !r.batch_id,
        approval: r.status === 'SUBMITTED' ? withBatchStatus(shownApproval(approvalDto(r), as), r) : null,
      };
    }),
    meta: pageMeta(q, total),
  };
}

/* What the Auditor changed on a form, newest first. */
const edits = (applicationId: string) =>
  rows<{ at: Date; by: string | null; changes: EditChange[] }>(
    `SELECT e.created_at AS at, coalesce(e.actor_name, u.name) AS by, e.changes
     FROM application_edits e LEFT JOIN panel_users u ON u.id = e.panel_user_id
     WHERE e.application_id = $1 ORDER BY e.seq DESC`,
    [applicationId],
  );

/* Where a form's approval is, its history, what was changed on it, and whether all its documents are verified. */
async function approvalOf(p: Application, as: FinalShownAs) {
  const [row, history, changes] = await Promise.all([
    one<ApprovalRow & { documents_verified_at: Date | null; documents_verified_by_name: string | null }>(
      `SELECT ${APPROVAL_COLUMNS}, p.documents_verified_at, dv.name AS documents_verified_by_name
       FROM applications p LEFT JOIN panel_users dv ON dv.id = p.documents_verified_by${APPROVAL_JOINS} WHERE p.id = $1`,
      [p.id],
    ),
    approvalHistory(p.id),
    edits(p.id),
  ]);
  return {
    documents_verified: {
      verified: !!row?.documents_verified_at,
      at: row?.documents_verified_at ?? null,
      by: row?.documents_verified_by_name ?? null,
    },
    approval: row && p.status === 'SUBMITTED' ? shownApproval(approvalDto(row), as) : null,
    history: shownHistory(history, as),
    edits: changes,
  };
}

/*
 * A draft as the student's page shows it: the name and the mobile number of the account where the form has none yet, as the form
 * itself starts with them (modules/student/application.service.ts). Only active fields, and only a draft: a submitted form is
 * shown, and corrected, exactly as it is stored.
 */
function draftWithAccount(program: Program, p: Application | null, form: Form, account: Account): Form {
  if (p?.status === 'SUBMITTED') return form;
  const own: Form = {
    first_name: form.first_name || account.first_name,
    last_name: form.last_name || account.last_name,
    father_name: fatherNameOf(program, p, account.middle_name),
    mobile_number: form.mobile_number || account.mobile,
  };
  return { ...form, ...Object.fromEntries(Object.entries(own).filter(([key]) => program.field(key)?.isActive)) };
}

/*
 * One student in full, at any stage: the form (the Aadhaar number in full), its documents with their checks, where the approval is,
 * what the Auditor changed, and whether this account can change it. Without an application it reads as an empty draft.
 */
export async function student(accountId: string, user: PanelUser) {
  const account = await studentAccount(accountId);
  const [program, p, as] = await Promise.all([loadProgram(), applicationOf(accountId), finalShownAs(user)]);
  const form = draftWithAccount(program, p, formOf(p, program), account);
  const aadhaar = aadhaarInFull(p);
  if (program.field('email')?.isActive) form.email ||= account.email;
  const [names, files, check, rest, returned, rejection, clears] = await Promise.all([
    referenceNames(program, form),
    p ? storedFiles(program, p.id) : [],
    p ? documentChecks(p.id) : () => ({ verified: false, at: null, by: null }),
    p ? approvalOf(p, as) : { documents_verified: { verified: false, at: null, by: null }, approval: null, history: [], edits: [] },
    p ? openReturn(pool, p.id) : null,
    p ? activeRejection(p.id) : null,
    /* Who cleared the history and when: only for those who may clear it. */
    p && can(user, 'batch_changes.manage') ? historyClearsOf(p.id) : null,
  ]);
  return {
    account: {
      id: account.id,
      name: account.full_name,
      email: account.email,
      mobile_number: account.mobile,
      created_at: account.created_at,
      email_verified_at: account.verified_at,
      last_login_at: account.last_login_at,
      /* Made by the centre (New student), not by the student online. */
      added_at_centre: account.added_at_centre,
    },
    status: p?.status ?? 'DRAFT',
    steps: {
      basic_completed_at: p?.basic_completed_at ?? null,
      main_completed_at: p?.main_completed_at ?? null,
      submitted_at: p?.submitted_at ?? null,
    },
    registration: p?.registration_code
      ? { registration_id: p.registration_code, registration_number: p.registration_number }
      : null,
    aadhaar,
    form,
    display: names,
    view_fields: viewFields(program, form, names, aadhaar),
    documents: documentList(program, files, check),
    ...rest,
    /* Not while the form is with the candidate to correct (program/returns): they change it then. */
    can_edit: can(user, 'students.edit') && canEdit(p) && !returned,
    locked_fields: lockedFields(p),
    /* Sent back to the candidate, not resubmitted yet: { reason, by, at, email_status, … } (GET …/returns lists them all). */
    returned,
    /* The rejection that brought the form back to the Auditor: the reason for the correction, kept after Clear History. */
    active_rejection: rejection,
    /* With batch_changes.manage only (left out otherwise): when the approval history was cleared and by whom, the latest first. */
    ...(clears ? { history_clears: clears } : {}),
  };
}
