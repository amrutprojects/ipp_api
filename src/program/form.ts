import { one, pool, type Db } from '../db/pool';
import type { FieldError } from '../http/errors';
import { maskAadhaar } from '../lib/aadhaar';
import { normaliseMobile } from '../lib/text';
import { byType } from './built-in';
import { CUSTOM_KEY_PREFIX, isLinkedKind, YES_NO, type Form, type Step } from './constants';
import { chosen, isBlank, missingText, typeIssue } from './field-types';
import { optionsKind, optionValue, type Program, type ProgramField } from './masters';
import { aadhaarDigits, MOBILE_FIELDS } from './rules';
import { ruleOf, validationIssue } from './validation';

/*
 * The form checked and shown by the program's masters: which fields there are, whether each is required, what its choices
 * are, what it is called now and what it is checked by (Masters → Form fields; what the program's own fields start with:
 * rules.ts).
 */

/* A field shown only in some cases: the disability details of a person with a disability, the scale of a CGPA. */
const DISABILITY_DETAILS: readonly string[] = ['disability_type', 'disability_certificate_number'];
export function applies(key: string, value: (key: string) => string): boolean {
  if (DISABILITY_DETAILS.includes(key)) return value('disability_status') === 'Yes';
  if (key === 'cgpa_scale') return value('grading_type') === 'CGPA';
  return true;
}

/*
 * The form as it is stored: every field of the program ('' when it has no value; always of the Aadhaar number), and the values
 * of own fields deleted since.
 */
export function storedForm(program: Program, data: Record<string, unknown>): Form {
  const keys = [...program.fields.map((f) => f.key), ...Object.keys(data).filter((k) => k.startsWith(CUSTOM_KEY_PREFIX))];
  return Object.fromEntries(
    keys.map((k) => {
      const v = data[k];
      return [k, typeof v === 'string' ? v : ''];
    }),
  );
}

export interface CheckOptions {
  /* Only the fields of this step (default: both); rules across fields still read the whole form. */
  step?: Step;
  /* The form as stored: a value it already holds and that is no longer offered is accepted (the Auditor's edit). */
  stored?: Form;
  db?: Db;
}

/*
 * Checks a step, or the whole form, against the active fields: switched-off fields are left out, a blank required field is
 * an error, a blank optional one is not checked further, and a filled one must have the right format, be one of the active
 * choices, and fit the other fields. `values` are the checked values (a field that does not apply is blank).
 */
export async function checkForm(
  program: Program,
  form: Form,
  opts: CheckOptions = {},
): Promise<{ values: Form; errors: FieldError[] }> {
  const values: Form = {};
  const errors: FieldError[] = [];
  const issue = (key: string, message: string) => errors.push({ field: `body.${key}`, message });
  const unchanged = (key: string, v: string) => !!opts.stored && (opts.stored[key]?.trim() ?? '') === v;
  /* A field's value; a switched-off field has none. */
  const value = (key: string) => (program.field(key)?.isActive ? (form[key] ?? '').trim() : '');

  const refs = (await one<{ district: boolean; centre: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM districts WHERE id = uuid_or_null($1) AND is_active) AS district,
            EXISTS (SELECT 1 FROM centres WHERE id = uuid_or_null($2) AND is_active) AS centre`,
    [value('district_id'), value('centre_id')],
    opts.db ?? pool,
  ))!;

  const choiceIssue = (f: ProgramField, v: string): string | null => {
    const { key, labelEn: label } = f;
    if (key === 'district_id') return refs.district || unchanged(key, v) ? null : `${label} not found or inactive`;
    if (key === 'centre_id') return refs.centre || unchanged(key, v) ? null : `${label} not found or inactive`;
    if (key === 'disability_status') return (YES_NO as readonly string[]).includes(v) ? null : `Select a valid ${label}`;
    const kind = optionsKind(f);
    if (!kind) return null;
    if (f.type === 'CHECKBOXES') {
      const before = opts.stored ? (chosen(opts.stored[key] ?? '') ?? []) : [];
      const offered = (o: string) => program.options(kind).some((x) => optionValue(x) === o) || before.includes(o);
      return chosen(v)!.every(offered) ? null : `Select valid choices for ${label}`;
    }
    /* A technology depends on the centre: it stays as it is only while the centre does. */
    const stays = unchanged(key, v) && (key !== 'technology' || unchanged('centre_id', value('centre_id')));
    if (stays && program.option(kind, v)) return null;
    if (!program.options(kind).some((o) => optionValue(o) === v))
      return isLinkedKind(kind) ? `${label} not found or inactive` : `Select a valid ${label}`;
    /* Against the technologies of the centre; a centre that is itself wrong has its own error. */
    const centreKnown = !!refs.centre || unchanged('centre_id', value('centre_id'));
    if (key === 'technology' && centreKnown && !program.technologies(value('centre_id')).some((o) => o.code === v))
      return `${label} is not offered at the selected centre`;
    return null;
  };

  /* What the field's type and its choices say of a value; its checks come after. */
  const checked = (f: ProgramField, v: string): { value: string; wrong: string[] } => {
    const wrong = typeIssue(f, v) ?? choiceIssue(f, v);
    return { value: v, wrong: wrong ? [wrong] : [] };
  };

  /* What a field's checks are made on: of the Aadhaar number its digits, of a mobile number the number itself. */
  const ownChecked = (f: ProgramField, v: string) =>
    byType(f) ? v : f.key === 'aadhaar_number' ? aadhaarDigits(v) : MOBILE_FIELDS.includes(f.key) ? normaliseMobile(v) : v;
  const isMobile = (key: string) => MOBILE_FIELDS.includes(key) || program.field(key)?.type === 'MOBILE';

  for (const f of program.activeFields(opts.step)) {
    const v = value(f.key);
    if (!applies(f.key, value)) {
      values[f.key] = '';
      continue;
    }
    if (isBlank(f.type, v)) {
      if (f.required) issue(f.key, missingText(f));
      else values[f.key] = '';
      continue;
    }
    const { value: kept, wrong } = checked(f, v);
    /* Then its checks (Masters → Form fields). An unchanged stored value stays accepted. */
    if (!wrong.length && !unchanged(f.key, v)) {
      const broken = await validationIssue(f, ownChecked(f, kept), form);
      if (broken) wrong.push(broken);
    }
    for (const message of wrong) issue(f.key, message);
    if (!wrong.length) values[f.key] = kept;
  }

  /*
   * The checks across fields (Masters → Form fields: "different from", "within its grading"): only of values that are right
   * on their own, and only when the field still has them.
   */
  const ok = (key: string) => values[key] || '';
  for (const f of program.activeFields(opts.step)) {
    const mine = ok(f.key);
    if (!mine) continue;
    const other = ruleOf(f.validation, 'different_from')?.value;
    if (typeof other === 'string' && program.field(other)?.isActive) {
      const same = (a: string, b: string) =>
        isMobile(f.key) || isMobile(other) ? normaliseMobile(a) === normaliseMobile(b) : a.toLowerCase() === b.toLowerCase();
      if (value(other) && same(mine, value(other))) issue(f.key, `${f.labelEn} must be different from ${program.label(other)}`);
    }
    if (ruleOf(f.validation, 'grading_scale') && f.type === 'NUMBER') {
      /* 0–100; a CGPA 0–its scale (the largest one while no scale is asked for; a missing one is reported on its own). */
      const grading = value('grading_type');
      const asked = program.field('cgpa_scale');
      const given = Number(value('cgpa_scale'));
      const largest = Math.max(0, ...program.options('CGPA_SCALE').map((o) => Number(o.code)));
      let limit = 100;
      if (grading === 'CGPA' && given) limit = given;
      else if (grading === 'CGPA' && !(asked?.isActive && asked.required)) limit = largest || 100;
      if (Number(mine) > limit)
        issue(
          f.key,
          `${grading ? (program.optionName('GRADING_TYPE', grading) ?? f.labelEn) : f.labelEn} must be between 0 and ${limit}`,
        );
    }
  }
  return { values, errors };
}

/* Names of the form's references and choices, as they are now (also for one since switched off or deleted). */
export async function referenceNames(program: Program, form: Form, db: Db = pool) {
  const row = (await one<{ centre: string | null; district: string | null }>(
    `SELECT (SELECT name FROM centres WHERE id = uuid_or_null($1)) AS centre,
            (SELECT name FROM districts WHERE id = uuid_or_null($2)) AS district`,
    [form.centre_id ?? '', form.district_id ?? ''],
    db,
  ))!;
  return namesOf(program, form, row);
}

/* The same, given the names of the form's centre and district (read beforehand, e.g. for many forms at once). */
export function namesOf(program: Program, form: Form, row: { centre: string | null; district: string | null }) {
  const choice = (key: string, kind: string) => (form[key] ? (program.optionName(kind, form[key]) ?? form[key]) : null);
  /* Typed, unless it was given choices of its own: shown as given. */
  const taluka = program.field('taluka');
  const talukaKind = taluka && optionsKind(taluka);
  return {
    caste: choice('caste_id', 'CASTE'),
    course_centre: choice('region_id', 'REGION'),
    education: choice('education_id', 'EDUCATION'),
    centre: row.centre,
    district: row.district,
    taluka: talukaKind ? choice('taluka', talukaKind) : form.taluka || null,
    religion: choice('religion', 'RELIGION'),
    technology: choice('technology', 'TECHNOLOGY'),
    gender: choice('gender', 'GENDER'),
    marital_status: choice('marital_status', 'MARITAL_STATUS'),
    educational_status: choice('educational_status', 'EDUCATIONAL_STATUS'),
    grading_type: choice('grading_type', 'GRADING_TYPE'),
    qualification_class: choice('qualification_class', 'QUALIFICATION_CLASS'),
  };
}
export type FormNames = ReturnType<typeof namesOf>;

const NAMED: Record<string, keyof FormNames> = {
  caste_id: 'caste',
  region_id: 'course_centre',
  education_id: 'education',
  centre_id: 'centre',
  district_id: 'district',
  religion: 'religion',
  technology: 'technology',
  gender: 'gender',
  marital_status: 'marital_status',
  educational_status: 'educational_status',
  grading_type: 'grading_type',
  qualification_class: 'qualification_class',
};

/* A field's value as people read it: names for choices, dates as stored, the Aadhaar masked; '' when it has none. */
export function fieldText(program: Program, f: ProgramField, form: Form, names: FormNames, aadhaarMasked: string | null): string {
  if (f.key === 'aadhaar_number')
    return aadhaarMasked ?? (form.aadhaar_number ? (maskAadhaar(form.aadhaar_number.slice(-4)) ?? '') : '');
  const v = form[f.key] ?? '';
  if (!v) return '';
  const named = NAMED[f.key];
  if (named) return names[named] ?? v;
  const kind = optionsKind(f);
  if (kind && f.type === 'CHECKBOXES') return (chosen(v) ?? []).map((o) => program.optionName(kind, o) ?? o).join(', ');
  return (kind ? program.optionName(kind, v) : null) ?? v;
}

/* The form as every login shows it: every active field in order, and a switched-off one that has a value. */
export function viewFields(program: Program, form: Form, names: FormNames, aadhaarMasked: string | null) {
  return program.fields
    .map((f) => ({
      key: f.key,
      step: f.step,
      label_en: f.labelEn,
      label_mr: f.labelMr ?? f.labelEn,
      type: f.type,
      value: f.key === 'aadhaar_number' ? '' : (form[f.key] ?? ''),
      text: fieldText(program, f, form, names, aadhaarMasked),
      custom: f.isCustom,
      active: f.isActive,
    }))
    .filter((f) => f.active || f.text)
    .map(({ active: _active, ...f }) => f);
}
export type ViewField = ReturnType<typeof viewFields>[number];
