import type { PanelUser } from '../http/auth';
import { readChain } from './chain';
import { STAGE_STATUS, type ApprovalStage } from './constants';

/*
 * Who sees the final approval is a permission of the role (final_approved.view, "Final approved candidates"), so the Super
 * Admin decides whether a centre's login or its auditor's sees it. A user without it sees a final approved student as still
 * with the last officer (Head Office, or the Super Admin while Head Office approval is off): no "Final approved" stage, filter
 * or count, no final approval in the history, and no notification of it. Batches work as before (start and end still need
 * every student final approved).
 */
export const FINAL_VIEW = 'final_approved.view';

/* What APPROVED is shown as to this user: APPROVED itself, or the last officer's stage. */
export type FinalShownAs = 'APPROVED' | 'HEAD_OFFICE' | 'ADMIN';
export async function finalShownAs(user: Pick<PanelUser, 'permissions'>): Promise<FinalShownAs> {
  if (user.permissions.has(FINAL_VIEW)) return 'APPROVED';
  return (await readChain()).headOffice ? 'HEAD_OFFICE' : 'ADMIN';
}

/* A stage as this user sees it. */
export const shownStage = <S extends string | null>(stage: S, as: FinalShownAs): S | FinalShownAs =>
  stage === 'APPROVED' ? as : stage;

/* An approval (program/approval.ts approvalDto) as this user sees it: the final step left out. */
export function shownApproval<
  T extends {
    stage: ApprovalStage | null;
    stage_label: string | null;
    register_id: string | null;
    last_event: { to: { stage: string } } | null;
  },
>(a: T, as: FinalShownAs): T {
  if (as === 'APPROVED' || a.stage !== 'APPROVED') return a;
  return {
    ...a,
    stage: as,
    stage_label: STAGE_STATUS[as],
    register_id: null,
    last_event: a.last_event?.to.stage === 'APPROVED' ? null : a.last_event,
  };
}

/* An approval history (program/approval.ts approvalHistory) as this user sees it: without the final approval. */
export const shownHistory = <E extends { to: { stage: string } }>(events: E[], as: FinalShownAs): E[] =>
  as === 'APPROVED' ? events : events.filter((e) => e.to.stage !== 'APPROVED');

/* Where a batch's students are, as this user sees it: the final approved counted with the last officer. */
export function shownProgress<P extends { stages: Record<'HEAD_OFFICE' | 'ADMIN' | 'APPROVED', number> }>(
  p: P,
  as: FinalShownAs,
): P {
  if (as === 'APPROVED') return p;
  return { ...p, stages: { ...p.stages, [as]: p.stages[as] + p.stages.APPROVED, APPROVED: 0 } };
}
export const NOT_READY_HIDDEN = 'A batch starts once the officers have given every student of it their last approval.';

/* A batch (modules/panel/batches.service.ts) as this user sees it. */
export function shownBatch<
  B extends {
    stages: Record<'HEAD_OFFICE' | 'ADMIN' | 'APPROVED', number>;
    run: { ready_reason: string | null };
    members?: { register_id: string | null; final_verified: boolean; approval: Parameters<typeof shownApproval>[0] }[];
  },
>(b: B, as: FinalShownAs): B {
  if (as === 'APPROVED') return b;
  const reason = b.run.ready_reason;
  return {
    ...shownProgress(b, as),
    run: { ...b.run, ready_reason: reason && /final approved/.test(reason) ? NOT_READY_HIDDEN : reason },
    ...(b.members && {
      members: b.members.map((m) => {
        const approval = shownApproval(m.approval, as);
        return { ...m, register_id: approval.register_id, final_verified: false, approval };
      }),
    }),
  };
}
