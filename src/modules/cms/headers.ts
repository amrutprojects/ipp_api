import type { Request, Response } from 'express';
import { z } from 'zod';
import { one, rows, transaction, type Db } from '../../db/pool';
import { Api } from '../../http/api';
import { AppError } from '../../http/errors';
import { ok } from '../../http/respond';
import { by, record, type By } from '../masters/common.service';
import { LOGO_FIELD, logoImage, receiveLogo, uploadedLogo, type LogoImage } from './logo';

/*
 * The headers of the system, set in Manage → CMS, two of them apart:
 *   - the public website's: its title (the landing page's Branding) with a logo on the left and one on the right;
 *   - the signed-in header (the panel, and the student portal's pages): a title, a by-line in English and Marathi, and a logo
 *     on the left and one on the right.
 * Each logo is one image of cms_assets (PNG, JPG, WebP or SVG of at most 1 MB: logo.ts). The website's left logo is the
 * landing page's one logo of before (key "logo", also served at /landing/logo).
 */
export const LOGO_SLOTS = {
  website_left: 'logo',
  website_right: 'logo_right',
  app_left: 'app_logo_left',
  app_right: 'app_logo_right',
  /* The browser tab's icon of the whole application: the website, the panel and the portal. */
  favicon: 'favicon',
} as const;
export type LogoSlot = keyof typeof LOGO_SLOTS;
const SLOT_NAMES: Record<LogoSlot, string> = {
  website_left: "The website's left logo",
  website_right: "The website's right logo",
  app_left: "The signed-in header's left logo",
  app_right: "The signed-in header's right logo",
  favicon: 'The favicon',
};
export const logoPath = (slot: LogoSlot) => `/cms/logos/${slot}`;

export interface SlotMeta {
  mime_type: string;
  size_bytes: number;
  version: string;
  updated_at: Date;
}
/* Every slot's image (without its bytes); a slot with none is left out. */
export async function logoMetas(db?: Db): Promise<Partial<Record<LogoSlot, SlotMeta>>> {
  const found = await rows<SlotMeta & { key: string }>(
    'SELECT key, mime_type, size_bytes, version, updated_at FROM cms_assets WHERE key = ANY($1::text[])',
    [Object.values(LOGO_SLOTS)],
    db,
  );
  const out: Partial<Record<LogoSlot, SlotMeta>> = {};
  for (const [slot, key] of Object.entries(LOGO_SLOTS) as [LogoSlot, string][]) {
    const row = found.find((r) => r.key === key);
    if (row)
      out[slot] = { mime_type: row.mime_type, size_bytes: row.size_bytes, version: row.version, updated_at: row.updated_at };
  }
  return out;
}
/* Where a page loads a slot's image: its address and version (the version changes the address when the image changes). */
export const shownLogo = (slot: LogoSlot, meta: SlotMeta | undefined) =>
  meta ? { path: logoPath(slot), version: meta.version } : null;

function saveSlot(who: By, slot: LogoSlot, image: LogoImage) {
  const key = LOGO_SLOTS[slot];
  return transaction(async (db) => {
    await db.query(
      `INSERT INTO cms_assets (key, mime_type, size_bytes, data, version, updated_by) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (key) DO UPDATE SET mime_type = EXCLUDED.mime_type, size_bytes = EXCLUDED.size_bytes,
         data = EXCLUDED.data, version = EXCLUDED.version, updated_by = EXCLUDED.updated_by`,
      [key, image.mime, image.data.length, image.data, image.version, who.user.id],
    );
    await record(db, who, 'edp.cms.logo.update', 'cms', key, { slot, mime_type: image.mime, size_bytes: image.data.length });
    return { ...(await logoMetas(db))[slot]!, path: logoPath(slot) };
  });
}

function removeSlot(who: By, slot: LogoSlot) {
  const key = LOGO_SLOTS[slot];
  return transaction(async (db) => {
    const gone = await db.query('DELETE FROM cms_assets WHERE key = $1', [key]);
    if (!gone.rowCount) throw AppError.notFound('There is no logo to remove');
    await record(db, who, 'edp.cms.logo.delete', 'cms', key, { slot });
  });
}

/* One image to the page: cached by its version; an SVG opened on its own can only be drawn. */
export async function sendLogo(req: Request, res: Response, key: string): Promise<void> {
  const logo = await one<{ mime_type: string; size_bytes: number; data: Buffer; version: string }>(
    'SELECT mime_type, size_bytes, data, version FROM cms_assets WHERE key = $1',
    [key],
  );
  if (!logo) throw AppError.notFound('There is no logo');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  const etag = `"${logo.version}"`;
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox");
  if (req.headers['if-none-match'] === etag) {
    res.status(304).end();
    return;
  }
  res.setHeader('Content-Type', logo.mime_type);
  res.setHeader('Content-Length', String(logo.size_bytes));
  res.end(logo.data);
}

/* ------------------------------------------------------------------------------------------- the signed-in header */

const APP_HEADER = 'app_header';
export const APP_HEADER_DEFAULTS = {
  title: '3 MONTH INTERNSHIP PLACEMENT PROGRAM',
  byline_en: 'by Sumago Infotech Pvt. Ltd.',
  byline_mr: 'सुमागो इन्फोटेक प्रा. लि. द्वारे',
};
export const TITLE_MAX = 80;
export const BYLINE_MAX = 120;
const text = (label: string, max: number) =>
  z
    .string({ invalid_type_error: `${label} must be text` })
    .trim()
    .max(max, `${label} must be at most ${max} characters`);
export const appHeaderBody = z
  .object({
    title: text('Title', TITLE_MAX).min(1, 'Title is required'),
    byline_en: text('By-line', BYLINE_MAX),
    byline_mr: text('Marathi by-line', BYLINE_MAX),
  })
  .strict();
export type AppHeader = z.infer<typeof appHeaderBody>;

/* The saved texts over the defaults (a text that is not there, or not text, is the default's). */
function readAppHeader(value: unknown): AppHeader {
  const v = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const pick = (k: keyof AppHeader) => (typeof v[k] === 'string' ? (v[k] as string) : APP_HEADER_DEFAULTS[k]);
  return { title: pick('title') || APP_HEADER_DEFAULTS.title, byline_en: pick('byline_en'), byline_mr: pick('byline_mr') };
}
const appHeaderRow = (db?: Db) =>
  one<{ value: unknown; updated_at: Date; updated_by: string | null }>(
    `SELECT d.value, d.updated_at, u.name AS updated_by
     FROM cms_documents d LEFT JOIN panel_users u ON u.id = d.updated_by WHERE d.key = $1`,
    [APP_HEADER],
    db,
  );

/* What every signed-in page (and the portal's sign-in pages) shows on top. left null = the built-in Sumago logo. */
export async function appHeader(db?: Db) {
  const [row, metas] = await Promise.all([appHeaderRow(db), logoMetas(db)]);
  return {
    ...readAppHeader(row?.value),
    logos: { left: shownLogo('app_left', metas.app_left), right: shownLogo('app_right', metas.app_right) },
    favicon: shownLogo('favicon', metas.favicon),
  };
}

async function manageAppHeader(db?: Db) {
  const [row, metas] = await Promise.all([appHeaderRow(db), logoMetas(db)]);
  const meta = (slot: LogoSlot) => (metas[slot] ? { ...metas[slot]!, path: logoPath(slot) } : null);
  return {
    ...readAppHeader(row?.value),
    defaults: APP_HEADER_DEFAULTS,
    logos: { left: meta('app_left'), right: meta('app_right') },
    favicon: meta('favicon'),
    updated_at: row?.updated_at ?? null,
    updated_by: row?.updated_by ?? null,
  };
}

function saveAppHeader(who: By, body: AppHeader) {
  return transaction(async (db) => {
    await db.query(
      `INSERT INTO cms_documents (key, value, updated_by) VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by`,
      [APP_HEADER, JSON.stringify(body), who.user.id],
    );
    await record(db, who, 'edp.cms.app_header.update', 'cms', APP_HEADER);
    return manageAppHeader(db);
  });
}

/* ------------------------------------------------------------------------------------------------------- routes */

const slotParams = z.object({
  slot: z.enum(Object.keys(LOGO_SLOTS) as [LogoSlot, ...LogoSlot[]], { errorMap: () => ({ message: 'Unknown logo' }) }),
});
const APP_HEADER_DTO =
  'AppHeader { title, byline_en, byline_mr, logos: { left, right: { path, version } | null }, favicon: { path, version } | null }';
const SLOT_DTO = 'Logo { mime_type, size_bytes, version, updated_at, path }';

export const headersApi = new Api('Headers: title and logos');

headersApi.get(
  '/cms/logos/:slot',
  {
    auth: 'public',
    summary: 'One logo of the headers (its address changes with ?v= when it changes)',
    params: slotParams,
    file: 'image/*',
  },
  async ({ req, res, params }) => sendLogo(req, res, LOGO_SLOTS[params.slot]),
);

headersApi.get(
  '/app-header',
  {
    auth: 'public',
    summary: 'The signed-in header: title, by-line and logos (left null = the built-in logo)',
    returns: APP_HEADER_DTO,
  },
  async ({ res }) => {
    res.setHeader('Cache-Control', 'public, max-age=60');
    ok(res, await appHeader());
  },
);

headersApi.get(
  '/manage/cms/app-header',
  {
    auth: 'panel',
    can: 'cms.view',
    summary: 'The signed-in header as saved, with its defaults',
    returns: `${APP_HEADER_DTO} with defaults, updated_at, updated_by`,
  },
  async ({ res }) => ok(res, await manageAppHeader()),
);

headersApi.put(
  '/manage/cms/app-header',
  {
    auth: 'panel',
    can: 'cms.edit',
    summary: 'Saves the signed-in header: title and by-lines',
    returns: APP_HEADER_DTO,
    body: appHeaderBody,
  },
  async (c) => ok(c.res, await saveAppHeader(by(c), c.body), 'Header saved'),
);

headersApi.put(
  '/manage/cms/logos/:slot',
  {
    auth: 'panel',
    can: 'cms.edit',
    summary: 'Replaces one logo of the headers: one PNG, JPG, WebP or SVG of at most 1 MB in the field "logo"',
    returns: SLOT_DTO,
    params: slotParams,
    multipart: { receive: receiveLogo, description: `One image in the field "${LOGO_FIELD}".` },
  },
  async (c) =>
    ok(
      c.res,
      await saveSlot(by(c), c.params.slot, logoImage(uploadedLogo(c.req), { ico: c.params.slot === 'favicon' })),
      `${SLOT_NAMES[c.params.slot]} saved`,
    ),
);

headersApi.delete(
  '/manage/cms/logos/:slot',
  { auth: 'panel', can: 'cms.edit', summary: 'Removes one logo of the headers', returns: 'null', params: slotParams },
  async (c) => {
    await removeSlot(by(c), c.params.slot);
    ok(c.res, null, `${SLOT_NAMES[c.params.slot]} removed`);
  },
);
