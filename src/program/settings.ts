import { config } from '../config';
import { one, pool, rows, type Db } from '../db/pool';
import { logger } from '../lib/logger';
import { BATCH_SIZE } from './constants';

/*
 * The settings the panel edits, one set per centre (table centre_settings), with the defaults used until a centre saves its
 * own. "batch": how many students a new batch of the centre has. "support": the contact line students see after submitting and in e-mails. "welcome": the
 * dialog shown once the account is created. "help": the Help button's contact details. "rejection": whether the Auditor
 * can send a submitted form back to the candidate (an e-mail with the reason; the candidate corrects it, and saving it sends
 * it back to the Auditor) — off until the centre switches it on.
 */
export interface SavedMeta {
  /* null = never saved: the defaults are in use. */
  updated_at: Date | null;
  /* The name of the panel user who saved it. */
  updated_by: string | null;
}

export interface BatchValue {
  size: number;
}
/* {email} and {mobile} in the message are replaced with the contact details. */
export interface SupportValue {
  message: string;
  email: string | null;
  mobile: string | null;
}
export interface WelcomeValue {
  enabled: boolean;
  title: string;
  message: string;
  /* Blank: the portal uses its own text, in the language the student chose. */
  button_label: string;
}
/* One line of the Help button; an e-mail address or a phone number is shown as a link. */
export interface HelpField {
  label: string;
  value: string;
}
export interface HelpValue {
  enabled: boolean;
  title: string;
  intro: string;
  fields: HelpField[];
}

/* "Enable Rejection Email Notification and Resubmission". */
export interface RejectionValue {
  enabled: boolean;
}

export interface SettingValues {
  batch: BatchValue;
  support: SupportValue;
  welcome: WelcomeValue;
  help: HelpValue;
  rejection: RejectionValue;
}
export type SettingKey = keyof SettingValues;

export type BatchSettings = BatchValue & SavedMeta;
export type SupportSettings = SupportValue & SavedMeta;
export type WelcomeSettings = WelcomeValue & SavedMeta;
export type HelpSettings = HelpValue & SavedMeta;
export type RejectionSettings = RejectionValue & SavedMeta;

/* The most lines of the Help button. */
export const HELP_FIELDS_MAX = 4;

export const DEFAULT_SUPPORT_MESSAGE =
  'If you have any query related to your registration, you can contact us on email ID {email} or mobile number {mobile}.';
const DEFAULT_HELP_TITLE = 'Need help?';

const DEFAULTS: { [K in SettingKey]: () => SettingValues[K] } = {
  batch: () => ({ size: BATCH_SIZE.DEFAULT }),
  support: () => ({ message: DEFAULT_SUPPORT_MESSAGE, ...config.support }),
  welcome: () => ({
    enabled: true,
    title: 'Congratulations! Your account is created',
    message:
      'Your mobile number is verified and your 3 Month Internship Placement Program account is ready. Fill in the form in three steps, upload your documents and submit it — you can see your application any time.',
    button_label: '',
  }),
  /* Whichever of SUPPORT_MOBILE and SUPPORT_EMAIL is set. */
  help: () => ({
    enabled: true,
    title: DEFAULT_HELP_TITLE,
    intro: 'For any query about your registration, you can contact the programme office.',
    fields: [
      { label: 'Contact Number', value: config.support.mobile ?? '' },
      { label: 'Email ID', value: config.support.email ?? '' },
    ].filter((f) => f.value),
  }),
  rejection: () => ({ enabled: false }),
};

const str = (v: unknown, fallback = '') => (typeof v === 'string' ? v : fallback);
const strOrNull = (v: unknown) => (typeof v === 'string' ? v : null);
/* A value saved before the flag existed counts as enabled. */
const flag = (v: unknown) => v !== false;

type Saved<K extends SettingKey> = { [P in keyof SettingValues[K]]?: unknown };

/* A saved row is JSON and may predate a field: read defensively, never trusting its shape. */
const SHAPES: { [K in SettingKey]: (v: Saved<K>) => SettingValues[K] } = {
  batch: (v) => {
    const n = Number(v.size);
    return { size: Number.isInteger(n) && n >= BATCH_SIZE.MIN && n <= BATCH_SIZE.MAX ? n : BATCH_SIZE.DEFAULT };
  },
  support: (v) => ({ message: str(v.message), email: strOrNull(v.email), mobile: strOrNull(v.mobile) }),
  welcome: (v) => ({
    enabled: flag(v.enabled),
    title: str(v.title, DEFAULTS.welcome().title),
    message: str(v.message, DEFAULTS.welcome().message),
    button_label: str(v.button_label),
  }),
  help: (v) => ({
    enabled: flag(v.enabled),
    title: str(v.title, DEFAULT_HELP_TITLE),
    intro: str(v.intro),
    fields: (Array.isArray(v.fields) ? (v.fields as (Partial<Record<keyof HelpField, unknown>> | null)[]) : [])
      .map((f) => ({ label: str(f?.label).trim(), value: str(f?.value).trim() }))
      .filter((f) => f.label && f.value)
      .slice(0, HELP_FIELDS_MAX),
  }),
  /* Unlike the flags above, off unless it was switched on. */
  rejection: (v) => ({ enabled: v.enabled === true }),
};

/*
 * The settings of one centre (centre_settings): each centre has its own, and none is shared. A centre that never saved one
 * has the defaults of the code. A student's are the ones of their centre; before they have one, the defaults.
 */
async function read<K extends SettingKey>(key: K, centreId: string, db: Db): Promise<SettingValues[K] & SavedMeta> {
  const row = await one<{ value: Saved<K> | null } & SavedMeta>(
    `SELECT s.value, s.updated_at, u.name AS updated_by
     FROM centre_settings s LEFT JOIN panel_users u ON u.id = s.updated_by WHERE s.centre_id = $1 AND s.key = $2`,
    [centreId, key],
    db,
  );
  if (!row) return { ...DEFAULTS[key](), updated_at: null, updated_by: null };
  return { ...SHAPES[key](row.value ?? {}), updated_at: row.updated_at, updated_by: row.updated_by };
}

/* A centre's setting as saved (else the defaults), when it was last saved and by whom. */
export const batchSettings = (centreId: string, db: Db = pool): Promise<BatchSettings> => read('batch', centreId, db);
export const supportSettings = (centreId: string, db: Db = pool): Promise<SupportSettings> => read('support', centreId, db);
export const welcomeSettings = (centreId: string, db: Db = pool): Promise<WelcomeSettings> => read('welcome', centreId, db);
export const helpSettings = (centreId: string, db: Db = pool): Promise<HelpSettings> => read('help', centreId, db);
export const rejectionSettings = (centreId: string, db: Db = pool): Promise<RejectionSettings> =>
  read('rejection', centreId, db);

/* How many students a new batch of the centre has, with the centre's name. */
export async function batchSizeOf(db: Db, centreId: string): Promise<{ size: number; name: string }> {
  const c = await one<{ name: string }>(`SELECT name FROM centres WHERE id = $1`, [centreId], db);
  return { name: c?.name ?? '', size: (await batchSettings(centreId, db)).size };
}

/* What students get: the value alone, and the defaults without a centre or when it cannot be read, so the portal and its e-mails still work. */
async function forStudents<K extends SettingKey>(key: K, centreId: string | null | undefined): Promise<SettingValues[K]> {
  if (!centreId) return DEFAULTS[key]();
  try {
    const { updated_at: _at, updated_by: _by, ...value } = await read(key, centreId, pool);
    return value as unknown as SettingValues[K];
  } catch (err) {
    logger.warn({ err, key }, 'a setting could not be read; using its default');
    return DEFAULTS[key]();
  }
}
export const supportForStudents = (centreId?: string | null) => forStudents('support', centreId);
export const welcomeForStudents = (centreId?: string | null) => forStudents('welcome', centreId);
export const helpForStudents = (centreId?: string | null) => forStudents('help', centreId);

export interface StudentSettings {
  support: SupportValue;
  welcome: WelcomeValue;
  help: HelpValue;
}
/* What the portal shows: the defaults (before a student chose a centre), and each active centre's own. */
export async function studentSettings(): Promise<{ defaults: StudentSettings; centres: Record<string, StudentSettings> }> {
  const defaults = { support: DEFAULTS.support(), welcome: DEFAULTS.welcome(), help: DEFAULTS.help() };
  const centres: Record<string, StudentSettings> = {};
  try {
    const saved = await rows<{ centre_id: string; key: 'support' | 'welcome' | 'help'; value: Saved<SettingKey> | null }>(
      `SELECT s.centre_id, s.key, s.value FROM centre_settings s JOIN centres c ON c.id = s.centre_id
       WHERE s.key IN ('support', 'welcome', 'help') AND c.is_active AND c.deleted_at IS NULL`,
    );
    for (const r of saved) {
      const own = (centres[r.centre_id] ??= { ...defaults });
      (own as unknown as Record<string, unknown>)[r.key] = SHAPES[r.key]((r.value ?? {}) as never);
    }
  } catch (err) {
    logger.warn({ err }, "the centres' settings could not be read; using the defaults");
  }
  return { defaults, centres };
}

/* Saves a centre's setting (the audit record is the caller's). */
export async function saveSetting<K extends SettingKey>(
  db: Db,
  centreId: string,
  key: K,
  value: SettingValues[K],
  panelUserId: string,
): Promise<void> {
  await db.query(
    `INSERT INTO centre_settings (centre_id, key, value, updated_at, updated_by) VALUES ($1, $2, $3::jsonb, now(), $4)
     ON CONFLICT (centre_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
    [centreId, key, JSON.stringify(value), panelUserId],
  );
}
