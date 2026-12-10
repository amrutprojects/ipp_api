import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { env, projectRoot } from '../../src/config/env';
import { portalLinks } from '../../src/config/portal-links';
import { pool } from '../../src/db/pool';
import { NOT_ALLOWED } from '../../src/http/auth';
import { cmsApis } from '../../src/modules/cms';
import { DEFAULT_CONTENT } from '../../src/modules/cms/defaults';
import { APP_HEADER_DEFAULTS } from '../../src/modules/cms/headers';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { FILES, makeAccount, makePanelUser, request, type TestPanelUser, type TestStudent } from '../helpers/factory';
import { audits, del, get, issues, NOBODY, patch, post, put, refused } from '../masters/helpers';

/* Method, path, who may call it (admin: a panel user with a permission to change) and the permission, of every endpoint of the module. */
const ENDPOINTS = [
  ['get', '/landing', 'public', null],
  ['get', '/landing/logo', 'public', null],
  ['get', '/manage/cms/landing', 'panel', 'cms.view'],
  ['put', '/manage/cms/landing', 'admin', 'cms.edit'],
  ['put', '/manage/cms/landing/logo', 'admin', 'cms.edit'],
  ['delete', '/manage/cms/landing/logo', 'admin', 'cms.edit'],
  ['get', '/manage/cms/courses', 'panel', 'cms.view'],
  ['post', '/manage/cms/courses', 'admin', 'cms.edit'],
  ['patch', '/manage/cms/courses/:id', 'admin', 'cms.edit'],
  ['delete', '/manage/cms/courses/:id', 'admin', 'cms.edit'],
  ['get', '/manage/cms/faqs', 'panel', 'cms.view'],
  ['post', '/manage/cms/faqs', 'admin', 'cms.edit'],
  ['patch', '/manage/cms/faqs/:id', 'admin', 'cms.edit'],
  ['delete', '/manage/cms/faqs/:id', 'admin', 'cms.edit'],
  ['get', '/cms/logos/:slot', 'public', null],
  ['get', '/app-header', 'public', null],
  ['get', '/manage/cms/app-header', 'panel', 'cms.view'],
  ['put', '/manage/cms/app-header', 'admin', 'cms.edit'],
  ['put', '/manage/cms/logos/:slot', 'admin', 'cms.edit'],
  ['delete', '/manage/cms/logos/:slot', 'admin', 'cms.edit'],
] as const;
const at = (path: string) => path.replace(':id', NOBODY).replace(':slot', 'app_right');

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const SVG = Buffer.from(
  '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
);

let admin: TestPanelUser;
let viewer: TestPanelUser;
let student: TestStudent;

beforeAll(async () => {
  await resetDatabase();
  student = await makeAccount();
});
beforeEach(async () => {
  await pool.query('TRUNCATE cms_documents, cms_assets, cms_courses, cms_faqs, audit_logs');
  admin = await makePanelUser('ADMIN');
  viewer = await makePanelUser('VIEWER');
});
afterAll(closeDatabase);

const course = (title: string, over: object = {}) =>
  post(admin, '/cms/courses', { title, description: `About ${title}`, icon: 'code', tags: ['A', 'B'], ...over });
const faq = (question: string, over: object = {}) =>
  post(admin, '/cms/faqs', { question, answer: `Answer to ${question}`, ...over });
const landing = () => request('get', '/landing');
/* A document as the public page gets it: an empty registration or login page is the server's. */
const shown = (content: typeof DEFAULT_CONTENT) => ({
  ...content,
  links: {
    ...content.links,
    register_url: content.links.register_url || env.portalLinks.register_url,
    login_url: content.links.login_url || env.portalLinks.login_url,
  },
});

describe('who may call what', () => {
  it('has exactly these endpoints', () => {
    const declared = cmsApis
      .flatMap((a) => a.endpoints)
      .map((e) => [e.method, e.path, e.can === 'cms.edit' ? 'admin' : e.auth, e.can ?? null]);
    expect(declared).toHaveLength(ENDPOINTS.length);
    for (const e of ENDPOINTS) expect(declared).toContainEqual([...e]);
  });

  it.each(ENDPOINTS.filter(([, , auth]) => auth !== 'public'))(
    '%s %s is refused without a panel session',
    async (method, path) => {
      for (const token of [undefined, student.token, 'not-a-token']) {
        const res = await request(method, at(path), token);
        expect(res.status).toBe(401);
      }
    },
  );

  it.each(ENDPOINTS.filter(([, , auth]) => auth === 'admin'))('%s %s is refused to a VIEWER', async (method, path) => {
    const res = await request(method, at(path), viewer.token).send({ title: 'X' });
    expect(res.status).toBe(403);
    expect(res.body.message).toBe(NOT_ALLOWED);
    expect(await audits('%')).toEqual([]);
  });

  it.each(ENDPOINTS.filter(([, , auth]) => auth === 'panel'))('%s %s is answered to a VIEWER', async (method, path) => {
    const res = await request(method, path, viewer.token);
    expect(res.status).toBe(200);
  });
});

describe('the public landing page', () => {
  it('starts from the defaults, readable from any origin', async () => {
    const res = await landing().set('Origin', 'https://landing.example.test');
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.headers['cache-control']).toBe('public, max-age=60');
    expect(res.body.data).toEqual({
      content: shown(DEFAULT_CONTENT),
      courses: [],
      faqs: [],
      logo: null,
      logo_right: null,
      favicon: null,
      updated_at: null,
      registration_open: true,
    });
  });

  it('shows only the active courses and FAQs, in order', async () => {
    await course('Zeta', { display_order: 5 });
    const hidden = (await course('Hidden')).body.data.id as string;
    await course('Alpha', { display_order: 20, registration_open: false, short_title: 'A' });
    await patch(admin, `/cms/courses/${hidden}`, { is_active: false });
    await faq('Second?', { display_order: 20 });
    await faq('First?', { display_order: 10, answer_kind: 'COURSES', answer: '' });
    const off = (await faq('Hidden?')).body.data.id as string;
    await patch(admin, `/cms/faqs/${off}`, { is_active: false });

    const { body } = await landing();
    expect(body.data.courses.map((c: { title: string }) => c.title)).toEqual(['Zeta', 'Alpha']);
    expect(body.data.courses[1]).toMatchObject({ short_title: 'A', registration_open: false, tags: ['A', 'B'] });
    expect(Object.keys(body.data.courses[0]).sort()).toEqual(
      ['description', 'icon', 'id', 'registration_open', 'short_title', 'tags', 'title'].sort(),
    );
    expect(body.data.faqs.map((f: { question: string }) => f.question)).toEqual(['First?', 'Second?']);
    expect(body.data.faqs[0]).toMatchObject({ answer_kind: 'COURSES', answer: '' });
  });
});

describe('the page document', () => {
  it('is saved whole by an ADMIN, shown on the page and audited', async () => {
    const content = clone(DEFAULT_CONTENT);
    content.hero.title_line1 = 'NEW TITLE';
    content.about.enabled = false;
    content.header.register = { ...content.header.register, label: 'Apply', action: 'url', url: 'https://apply.example.test/' };
    const res = await put(admin, '/cms/landing', { content });
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Landing page saved');
    expect(res.body.data).toMatchObject({ content, defaults: DEFAULT_CONTENT, logo: null, updated_by: admin.name });

    expect((await landing()).body.data.content).toEqual(shown(content));
    expect((await get(viewer, '/cms/landing')).body.data.content).toEqual(content);
    expect(await audits('edp.cms.%')).toEqual([
      expect.objectContaining({ action: 'edp.cms.landing.update', resource: 'cms', resource_id: 'landing', actor_id: admin.id }),
    ]);
  });

  it('refuses links that are not web addresses and buttons without text', async () => {
    const content = clone(DEFAULT_CONTENT);
    content.links.register_url = 'javascript:alert(1)';
    content.hero.primary = { ...content.hero.primary, label: '' };
    content.final_cta.primary = { ...content.final_cta.primary, action: 'url', url: '' };
    (content.benefits.items[0] as { icon: string }).icon = 'not-an-icon';
    const problems = issues(await put(admin, '/cms/landing', { content }));
    expect(problems).toMatchObject({
      'body.content.links.register_url': 'Registration page must be a full address starting with https://',
      'body.content.hero.primary.label': 'Button text is required',
      'body.content.final_cta.primary.url': 'Link is required',
      'body.content.benefits.items.0.icon': 'Choose an icon from the list',
    });
    expect((await landing()).body.data.content).toEqual(shown(DEFAULT_CONTENT));
  });

  it('reads a stored part that no longer passes as its default, keeping the other parts', async () => {
    const stored = { hero: { title_line1: 'Kept', stats: 'broken' }, links: { register_url: 'ftp://x' }, extra: 1 };
    await pool.query(`INSERT INTO cms_documents (key, value) VALUES ('landing', $1)`, [JSON.stringify(stored)]);
    const { content } = (await landing()).body.data;
    expect(content.hero).toEqual(DEFAULT_CONTENT.hero);
    expect(content.links).toEqual(shown(DEFAULT_CONTENT).links);
    expect(content).not.toHaveProperty('extra');

    await pool.query(`UPDATE cms_documents SET value = $1`, [JSON.stringify({ hero: { title_line1: 'Kept' } })]);
    expect((await landing()).body.data.content.hero).toEqual({ ...DEFAULT_CONTENT.hero, title_line1: 'Kept' });
  });
});

describe('the registration and login pages', () => {
  it('come from PORTAL_REGISTER_URL and PORTAL_LOGIN_URL, else from PORTAL_URL', () => {
    expect(portalLinks({ PORTAL_URL: 'https://testipp.example.test/' })).toEqual({
      register_url: 'https://testipp.example.test/register',
      login_url: 'https://testipp.example.test/login',
    });
    expect(
      portalLinks({
        PORTAL_URL: 'https://testipp.example.test',
        PORTAL_REGISTER_URL: 'https://apply.example.test/sign-up',
        PORTAL_LOGIN_URL: 'https://apply.example.test/sign-in',
      }),
    ).toEqual({ register_url: 'https://apply.example.test/sign-up', login_url: 'https://apply.example.test/sign-in' });
  });

  it("are the server's own while the CMS leaves them empty, and an address saved in the CMS wins", async () => {
    expect((await landing()).body.data.content.links).toEqual({ ...env.portalLinks, landing_url: '' });
    const panel = (await get(viewer, '/cms/landing')).body.data;
    expect(panel.content.links).toEqual({ register_url: '', login_url: '', landing_url: '' });
    expect(panel.portal_links).toEqual(env.portalLinks);

    const content = clone(DEFAULT_CONTENT);
    content.links.register_url = 'https://apply.example.test/register';
    expect((await put(admin, '/cms/landing', { content })).status).toBe(200);
    expect((await landing()).body.data.content.links).toEqual({
      register_url: 'https://apply.example.test/register',
      login_url: env.portalLinks.login_url,
      landing_url: '',
    });
  });

  it('replace {register_url} and {login_url} in the answers the page shows, not in the panel', async () => {
    await faq('Where?', { answer: 'Register at {register_url}, then log in at {login_url}.' });
    expect((await landing()).body.data.faqs[0].answer).toBe(
      `Register at ${env.portalLinks.register_url}, then log in at ${env.portalLinks.login_url}.`,
    );
    expect((await get(viewer, '/cms/faqs')).body.data[0].answer).toBe('Register at {register_url}, then log in at {login_url}.');
  });

  it('while self-registration is closed, leave out the answers that lead to the register or login page', async () => {
    await faq('Where?', { answer: 'Register at {register_url}.' });
    await faq('Account?', { answer: 'Log in at {login_url}.' });
    await faq('Fees?', { answer: 'None.' });
    await pool.query(`INSERT INTO settings (key, value) VALUES ('self_registration', '{"open": false}') ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
    const closed = (await landing()).body.data;
    expect([closed.registration_open, closed.faqs.map((f: { question: string }) => f.question)]).toEqual([false, ['Fees?']]);
    await pool.query(`UPDATE settings SET value = '{"open": true}' WHERE key = 'self_registration'`);
    expect((await landing()).body.data.faqs.map((f: { question: string }) => f.question)).toEqual(['Where?', 'Account?', 'Fees?']);
  });

  it('migration 0014 gives the two starting answers the tokens, leaving an edited answer alone', async () => {
    await pool.query(
      `INSERT INTO cms_faqs (question, answer, answer_kind, display_order) VALUES
         ('Where can I register?', 'Register on the official portal: https://ipp.sumago.ai/register', 'TEXT', 10),
         ('How can I access my account?', 'Log in to your account at: https://ipp.sumago.ai/login', 'TEXT', 20),
         ('Edited?', 'Our own words: https://ipp.sumago.ai/register', 'TEXT', 30)`,
    );
    await pool.query(fs.readFileSync(path.join(projectRoot, 'src/db/migrations/0014_landing_link_tokens.sql'), 'utf8'));
    const { rows } = await pool.query<{ answer: string }>('SELECT answer FROM cms_faqs ORDER BY display_order');
    expect(rows.map((r) => r.answer)).toEqual([
      'Register on the official portal: {register_url}',
      'Log in to your account at: {login_url}',
      'Our own words: https://ipp.sumago.ai/register',
    ]);
  });
});

describe('courses', () => {
  it('are added, changed, hidden and deleted', async () => {
    const res = await course('Cyber Security', { short_title: 'Cyber', tags: ['Network Security'] });
    expect(res.status).toBe(201);
    const id = res.body.data.id as string;
    expect(res.body.data).toMatchObject({
      title: 'Cyber Security',
      short_title: 'Cyber',
      icon: 'code',
      tags: ['Network Security'],
      registration_open: true,
      display_order: 10,
      is_active: true,
    });
    expect((await course('Second')).body.data.display_order).toBe(20);

    const changed = await patch(admin, `/cms/courses/${id}`, { short_title: '', registration_open: false, icon: 'shield' });
    expect(changed.body.data).toMatchObject({ short_title: null, registration_open: false, icon: 'shield' });

    refused(await course('cyber security'), 409, 'A course with this title already exists');
    expect(issues(await course('X', { icon: 'nope', tags: ['A', 'a'] }))).toMatchObject({
      'body.icon': 'Choose an icon from the list',
      'body.tags': 'Each tag only once',
    });
    expect(issues(await patch(admin, `/cms/courses/${id}`, {}))).toBeTruthy();

    expect((await del(admin, `/cms/courses/${id}`)).body.message).toBe('Course deleted');
    expect((await get(admin, '/cms/courses')).body.data.map((c: { title: string }) => c.title)).toEqual(['Second']);
    refused(await patch(admin, `/cms/courses/${id}`, { is_active: true }), 404, 'Course not found');
    refused(await del(admin, `/cms/courses/${NOBODY}`), 404, 'Course not found');
    /* A deleted title can be used again. */
    expect((await course('Cyber Security')).status).toBe(201);
    expect((await audits('edp.cms.course.%')).map((a) => a.action)).toEqual([
      'edp.cms.course.create',
      'edp.cms.course.create',
      'edp.cms.course.update',
      'edp.cms.course.delete',
      'edp.cms.course.create',
    ]);
  });
});

describe('FAQs', () => {
  it('need an answer unless they list the courses', async () => {
    expect(issues(await faq('Empty?', { answer: ' ' }))).toEqual({ 'body.answer': 'Answer is required' });
    const listing = await faq('Which courses?', { answer: '', answer_kind: 'COURSES' });
    expect(listing.status).toBe(201);
    const id = listing.body.data.id as string;
    expect(issues(await patch(admin, `/cms/faqs/${id}`, { answer_kind: 'TEXT' }))).toEqual({
      'body.answer': 'Answer is required',
    });
    expect((await patch(admin, `/cms/faqs/${id}`, { answer_kind: 'TEXT', answer: 'All of them.' })).body.data).toMatchObject({
      answer_kind: 'TEXT',
      answer: 'All of them.',
    });
    refused(await faq('which courses?'), 409, 'This question is already in the list');
    expect((await del(admin, `/cms/faqs/${id}`)).status).toBe(200);
    expect((await get(admin, '/cms/faqs')).body.data).toEqual([]);
  });
});

describe('the logo', () => {
  const upload = (file: Buffer, name: string, by: TestPanelUser = admin) =>
    request('put', '/manage/cms/landing/logo', by.token).attach('logo', file, name);

  it('is uploaded, served to any page with its version, and removed', async () => {
    const res = await upload(FILES.png, 'logo.png');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ mime_type: 'image/png', size_bytes: FILES.png.length, path: '/landing/logo' });
    const version = res.body.data.version as string;
    expect((await landing()).body.data.logo).toEqual({ path: '/landing/logo', version });

    const image = await request('get', '/landing/logo');
    expect(image.status).toBe(200);
    expect(image.headers['content-type']).toBe('image/png');
    expect(image.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(image.headers['etag']).toBe(`"${version}"`);
    expect(Buffer.compare(image.body as Buffer, FILES.png)).toBe(0);
    expect((await request('get', '/landing/logo').set('If-None-Match', `"${version}"`)).status).toBe(304);

    expect((await upload(SVG, 'logo.svg')).body.data.mime_type).toBe('image/svg+xml');
    const svg = await request('get', '/landing/logo');
    expect(svg.headers['content-security-policy']).toContain('sandbox');

    expect((await del(admin, '/cms/landing/logo')).body.message).toBe('Logo removed');
    expect((await landing()).body.data.logo).toBeNull();
    refused(await request('get', '/landing/logo'), 404, 'There is no logo');
    refused(await del(admin, '/cms/landing/logo'), 404, 'There is no logo to remove');
    expect((await audits('edp.cms.logo.%')).map((a) => a.action)).toEqual([
      'edp.cms.logo.update',
      'edp.cms.logo.update',
      'edp.cms.logo.delete',
    ]);
  });

  it('must be a PNG, JPG, WebP or a plain SVG of at most 1 MB', async () => {
    expect(issues(await upload(FILES.pdf, 'logo.pdf'))).toEqual({ logo: 'The logo must be a PNG, JPG, WebP or SVG image' });
    const scripted = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    expect(issues(await upload(scripted, 'logo.svg'))).toEqual({
      logo: 'The SVG contains scripts or event handlers; export it again as a plain image',
    });
    const handler = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>');
    expect((await upload(handler, 'logo.svg')).status).toBe(422);
    const big = Buffer.concat([FILES.png, Buffer.alloc(1024 * 1024)]);
    expect(issues(await upload(big, 'logo.png'))).toEqual({ logo: 'The logo must be at most 1 MB' });
    expect(issues(await request('put', '/manage/cms/landing/logo', admin.token))).toEqual({ logo: 'Choose an image' });
    expect((await landing()).body.data.logo).toBeNull();
  });
});

describe('the headers: the signed-in header and the logos on each side of a title', () => {
  const upload = (slot: string, file: Buffer = FILES.png, name = 'logo.png', by: TestPanelUser = admin) =>
    request('put', `/manage/cms/logos/${slot}`, by.token).attach('logo', file, name);
  const header = () => request('get', '/app-header');

  it('starts from the built-in texts and the built-in logo, for anyone', async () => {
    const res = await header();
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ ...APP_HEADER_DEFAULTS, logos: { left: null, right: null }, favicon: null });
    const manage = await get(viewer, '/cms/app-header');
    expect(manage.body.data).toMatchObject({ ...APP_HEADER_DEFAULTS, defaults: APP_HEADER_DEFAULTS, updated_at: null });
  });

  it('saves the title and the lines under it; the title is required, nothing else is taken', async () => {
    const body = { title: '  IPP Portal ', byline_en: 'by Sarthi', byline_mr: '' };
    const res = await put(admin, '/cms/app-header', body);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ title: 'IPP Portal', byline_en: 'by Sarthi', byline_mr: '', updated_by: admin.name });
    expect((await header()).body.data).toMatchObject({ title: 'IPP Portal', byline_en: 'by Sarthi', byline_mr: '' });
    expect((await audits('edp.cms.app_header.%')).map((a) => a.action)).toEqual(['edp.cms.app_header.update']);

    expect(issues(await put(admin, '/cms/app-header', { ...body, title: '  ' }))).toEqual({ 'body.title': 'Title is required' });
    expect(issues(await put(admin, '/cms/app-header', { ...body, title: 'x'.repeat(81) }))).toEqual({
      'body.title': 'Title must be at most 80 characters',
    });
    expect((await put(admin, '/cms/app-header', { ...body, logo: 'x' })).status).toBe(422);
    expect((await header()).body.data.title).toBe('IPP Portal');
  });

  it('a logo on each side of the signed-in title and on the right of the website title, each served and removed on its own', async () => {
    const left = await upload('app_left');
    expect(left.status).toBe(200);
    expect(left.body.data).toMatchObject({ mime_type: 'image/png', path: '/cms/logos/app_left' });
    const right = await upload('app_right', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'r.svg');
    expect(right.body.data).toMatchObject({ mime_type: 'image/svg+xml', path: '/cms/logos/app_right' });
    const site = await upload('website_right');
    expect(site.status).toBe(200);

    expect((await header()).body.data.logos).toEqual({
      left: { path: '/cms/logos/app_left', version: left.body.data.version },
      right: { path: '/cms/logos/app_right', version: right.body.data.version },
    });
    /* The website: its left logo stays the landing page's logo (none yet), the right one is new. */
    expect((await landing()).body.data).toMatchObject({ logo: null, logo_right: { path: '/cms/logos/website_right', version: site.body.data.version } });
    expect((await get(viewer, '/cms/landing')).body.data.logo_right).toMatchObject({ path: '/cms/logos/website_right' });

    const image = await request('get', '/cms/logos/app_right');
    expect(image.status).toBe(200);
    expect(image.headers['content-type']).toBe('image/svg+xml');
    expect(image.headers['content-security-policy']).toContain('sandbox');

    /* The website's left logo is the landing page's one logo of before. */
    await request('put', '/manage/cms/landing/logo', admin.token).attach('logo', FILES.png, 'logo.png');
    expect((await request('get', '/cms/logos/website_left')).status).toBe(200);

    expect((await del(admin, '/cms/logos/app_right')).status).toBe(200);
    expect((await header()).body.data.logos.right).toBeNull();
    expect((await request('get', '/cms/logos/app_right')).status).toBe(404);
    expect((await del(admin, '/cms/logos/app_right')).status).toBe(404);
    expect((await header()).body.data.logos.left).not.toBeNull();
    expect((await audits('edp.cms.logo.%')).map((a) => [a.action, (a.details as { slot?: string } | null)?.slot ?? null])).toEqual([
      ['edp.cms.logo.update', 'app_left'],
      ['edp.cms.logo.update', 'app_right'],
      ['edp.cms.logo.update', 'website_right'],
      ['edp.cms.logo.update', null],
      ['edp.cms.logo.delete', 'app_right'],
    ]);
  });

  it('the favicon of the whole application: an ICO, PNG or SVG, given to the website and to the signed-in pages', async () => {
    const ICO = Buffer.concat([Buffer.from([0, 0, 1, 0, 1, 0]), Buffer.alloc(16), FILES.png]);
    const res = await upload('favicon', ICO, 'favicon.ico');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ mime_type: 'image/x-icon', path: '/cms/logos/favicon' });
    const shown = { path: '/cms/logos/favicon', version: res.body.data.version };
    expect((await header()).body.data.favicon).toEqual(shown);
    expect((await landing()).body.data.favicon).toEqual(shown);
    expect((await get(viewer, '/cms/landing')).body.data.favicon).toMatchObject({ mime_type: 'image/x-icon' });
    expect((await get(viewer, '/cms/app-header')).body.data.favicon).toMatchObject({ mime_type: 'image/x-icon' });
    const icon = await request('get', '/cms/logos/favicon');
    expect(icon.headers['content-type']).toBe('image/x-icon');

    /* An ICO is a favicon only, never a logo; a PDF is neither. */
    expect(issues(await upload('app_left', ICO, 'x.ico'))).toEqual({ logo: 'The logo must be a PNG, JPG, WebP or SVG image' });
    expect(issues(await upload('favicon', FILES.pdf, 'x.pdf'))).toEqual({ logo: 'The icon must be a PNG, JPG, WebP, SVG or ICO image' });
    expect((await upload('favicon', FILES.png, 'favicon.png')).body.data.mime_type).toBe('image/png');
    expect((await del(admin, '/cms/logos/favicon')).status).toBe(200);
    expect((await header()).body.data.favicon).toBeNull();
  });

  it('refuses an unknown logo, a file that is not an image, and a viewer', async () => {
    expect((await upload('footer')).status).toBe(404);
    expect((await request('get', '/cms/logos/footer')).status).toBe(404);
    expect(issues(await upload('app_left', FILES.pdf, 'logo.pdf'))).toEqual({ logo: 'The logo must be a PNG, JPG, WebP or SVG image' });
    expect((await upload('app_left', FILES.png, 'logo.png', viewer)).status).toBe(403);
    expect((await header()).body.data.logos.left).toBeNull();
  });
});
