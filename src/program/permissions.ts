/*
 * What a panel user may do: the catalogue of permissions, by module (docs/RBAC_CENTRES_PLAN.md). A role is a set of these
 * keys; a user can be given more, or denied some, on their own. The Super Admin may do everything, and alone manages panel
 * users and roles (those are never permissions, so nobody can widen their own access). The panel shows the catalogue as
 * it is (GET /manage/permissions), so a module added here is offered for every role at once.
 */
export interface PermissionModule {
  key: string;
  label: string;
  /* Whether it reads or changes students' data, and so only of the user's centres. */
  centreWise: boolean;
  actions: { key: string; label: string }[];
}

export const PERMISSION_MODULES = [
  { key: 'dashboard', label: 'Dashboard', centreWise: true, actions: [{ key: 'view', label: 'View' }] },
  {
    key: 'students',
    label: 'Students',
    centreWise: true,
    actions: [
      { key: 'view', label: 'View' },
      { key: 'create', label: 'Fill a new form (at the centre)' },
      { key: 'export', label: 'Export' },
      { key: 'edit', label: 'Edit form and documents' },
      { key: 'delete', label: 'Delete and restore' },
    ],
  },
  {
    key: 'documents',
    label: 'Document verification',
    centreWise: true,
    actions: [
      { key: 'view', label: 'View and download' },
      { key: 'verify', label: 'Verify' },
    ],
  },
  {
    key: 'approval',
    label: 'Approval',
    centreWise: true,
    actions: [
      { key: 'approve', label: 'Approve' },
      { key: 'return', label: 'Reject (send back to the candidate)' },
    ],
  },
  /*
   * Seeing that a student is final approved (program/final-view.ts): the stage, filter, count, history step and the bell.
   * Without it, a final approved student shows as still with the last officer. Batches start and end the same either way.
   */
  {
    key: 'final_approved',
    label: 'Final approved candidates',
    centreWise: true,
    actions: [{ key: 'view', label: 'View' }],
  },
  {
    key: 'followups',
    label: 'Follow-ups',
    centreWise: true,
    actions: [
      { key: 'view', label: 'View' },
      { key: 'create', label: 'Create' },
    ],
  },
  {
    key: 'batches',
    label: 'Batches',
    centreWise: true,
    actions: [
      { key: 'view', label: 'View' },
      { key: 'create', label: 'Create' },
      { key: 'edit', label: 'Edit and add students' },
      { key: 'run', label: 'Start and end' },
      { key: 'export', label: 'Export' },
    ],
  },
  {
    key: 'batch_changes',
    label: 'Change batch and clear history',
    centreWise: true,
    actions: [{ key: 'manage', label: 'Manage' }],
  },
  {
    key: 'settings',
    label: 'Settings',
    centreWise: true,
    actions: [
      { key: 'view', label: 'View' },
      { key: 'edit', label: 'Edit' },
    ],
  },
  {
    key: 'technologies',
    label: 'Technologies of a centre',
    centreWise: true,
    actions: [
      { key: 'view', label: 'View' },
      { key: 'edit', label: 'Edit' },
    ],
  },
  {
    key: 'masters',
    label: 'Masters',
    centreWise: false,
    actions: [
      { key: 'view', label: 'View' },
      { key: 'edit', label: 'Create, edit and delete' },
    ],
  },
  {
    key: 'centres',
    label: 'Center Master',
    centreWise: false,
    actions: [
      { key: 'view', label: 'View' },
      { key: 'edit', label: 'Create, edit and delete' },
    ],
  },
  {
    key: 'link',
    label: 'Sarthi connection',
    centreWise: false,
    actions: [
      { key: 'view', label: 'View' },
      { key: 'manage', label: 'Retry and test' },
    ],
  },
  {
    key: 'cms',
    label: 'CMS (landing page)',
    centreWise: false,
    actions: [
      { key: 'view', label: 'View' },
      { key: 'edit', label: 'Edit' },
    ],
  },
  { key: 'activity', label: 'Activity log', centreWise: false, actions: [{ key: 'view', label: 'View' }] },
  /*
   * The officers' approval chain (docs/OFFICER_APPROVALS.md), as it was in Sarthi: see the officers' screens, and decide at a
   * level. By district (a Divisional Officer's districts), not by centre. The Super Admin decides only the final approval while
   * Head Office approval is off, whatever their permissions.
   */
  {
    key: 'officer',
    label: 'Officer approval',
    centreWise: false,
    actions: [
      { key: 'view', label: 'View (read-only)' },
      { key: 'division', label: 'Decide as Divisional Officer' },
      { key: 'coep', label: 'Decide as COEP' },
      { key: 'head_office', label: 'Decide as Head Office' },
    ],
  },
] as const satisfies readonly PermissionModule[];

type Module = (typeof PERMISSION_MODULES)[number];
export type Permission = { [M in Module as M['key']]: `${M['key']}.${M['actions'][number]['key']}` }[Module['key']];

export const PERMISSIONS: readonly Permission[] = PERMISSION_MODULES.flatMap((m) =>
  m.actions.map((a) => `${m.key}.${a.key}` as Permission),
);
const KNOWN = new Set<string>(PERMISSIONS);
export const isPermission = (key: string): key is Permission => KNOWN.has(key);

/*
 * A user's permissions: the role's, with the user's own grants added and denials taken away (a denial wins). Keys no longer
 * in the catalogue are ignored. A role that is switched off gives nothing.
 */
export function effectivePermissions(
  role: { isSuper: boolean; isActive: boolean; permissions: string[] },
  own: { permission: string; allowed: boolean }[],
): Set<Permission> {
  if (role.isSuper) return new Set(PERMISSIONS);
  if (!role.isActive) return new Set();
  const result = new Set<Permission>(role.permissions.filter(isPermission));
  for (const o of own) if (o.allowed && isPermission(o.permission)) result.add(o.permission);
  for (const o of own) if (!o.allowed && isPermission(o.permission)) result.delete(o.permission);
  return result;
}
