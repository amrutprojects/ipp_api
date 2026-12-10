import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../../src/config';
import { rows } from '../../src/db/pool';
import { NOT_ALLOWED } from '../../src/http/auth';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { makeCentre, makePanelUser, type TestPanelUser } from '../helpers/factory';
import { audits, detailsOf, fieldsOf, get, put, UNKNOWN_ID } from './helpers';

let admin: TestPanelUser;
let viewer: TestPanelUser;
let centre: string;
const contact = { ...config.support };
beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('ADMIN', { name: 'Settings Admin' });
  viewer = await makePanelUser('VIEWER');
  centre = await makeCentre({ name: 'Main Centre' });
  Object.assign(config.support, { email: 'help@example.test', mobile: '9000000001' });
});
afterAll(async () => {
  Object.assign(config.support, contact);
  await closeDatabase();
});

const path = (key: string, id = centre) => `/manage/centres/${id}/settings/${key}`;
const read = async (key: string) => (await get(path(key), viewer.token)).body.data;
const save = (key: string, body: object) => put(path(key), admin.token, body);

describe('batch size', () => {
  it('is 30 until it is set to another whole number from 1 to 100', async () => {
    expect(await read('batch')).toEqual({ size: 30, updated_at: null, updated_by: null, district_required: true });
    for (const [size, message] of [
      [0, 'Batch size must be at least 1'],
      [101, 'Batch size must be at most 100'],
      [2.5, 'Batch size must be a whole number'],
      ['2', 'Batch size must be a number'],
      [null, 'Batch size must be a number'],
    ] as const)
      expect(detailsOf(await save('batch', { size }))).toEqual([{ field: 'body.size', message }]);
    expect(detailsOf(await save('batch', {}))).toEqual([{ field: 'body.size', message: 'Batch size is required' }]);
    /* District sizes are gone: a centre has one size. */
    expect(fieldsOf(await save('batch', { size: 5, districts: [] }))).toEqual(['body.districts']);
    expect(await read('batch')).toEqual({ size: 30, updated_at: null, updated_by: null, district_required: true });

    const res = await save('batch', { size: 2 });
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Batch size saved');
    expect(res.body.data).toEqual({
      size: 2,
      updated_at: expect.any(String),
      updated_by: 'Settings Admin',
      district_required: true,
    });
    expect(await read('batch')).toEqual(res.body.data);
    expect((await save('batch', { size: 100 })).body.data.size).toBe(100);
    expect((await save('batch', { size: 1 })).body.data.size).toBe(1);
    expect(await rows(`SELECT centre_id, key FROM centre_settings`)).toEqual([{ centre_id: centre, key: 'batch' }]);
    const log = await audits('edp.settings.batch');
    expect(log).toHaveLength(3);
    expect(log[0]).toMatchObject({
      resource: 'settings',
      resource_id: centre,
      actor_kind: 'PANEL',
      actor_id: admin.id,
      details: { key: 'batch' },
    });
  });

  it('is for settings.edit to change', async () => {
    const res = await put(path('batch'), viewer.token, { size: 5 });
    expect([res.status, res.body.message]).toEqual([403, NOT_ALLOWED]);
  });

  it('"Batches: Set the batch size" sets it at its own centres, and none of the other settings', async () => {
    const other = await makeCentre({ name: 'Other Centre' });
    const auditor = await makePanelUser(
      { permissions: ['batches.view', 'batches.create', 'batches.size'] },
      { name: 'Centre Auditor', centres: [centre] },
    );
    expect((await get(path('batch'), auditor.token)).body.data.size).toBe(30);
    const res = await put(path('batch'), auditor.token, { size: 12 });
    expect([res.status, res.body.data.size, res.body.data.updated_by]).toEqual([200, 12, 'Centre Auditor']);
    /* The centre's size list (Settings and Create batch) shows it. */
    expect((await get('/manage/settings/batch-sizes', auditor.token)).body.data.centres).toEqual([
      expect.objectContaining({ centre_id: centre, size: 12 }),
    ]);
    /* Another centre is not its own. */
    expect((await put(path('batch', other), auditor.token, { size: 12 })).status).toBe(404);
    /* The centre's other settings stay with Settings: Edit. */
    for (const key of ['support', 'welcome', 'help', 'rejection']) {
      expect((await get(path(key), auditor.token)).status).toBe(403);
      expect((await put(path(key), auditor.token, {})).status).toBe(403);
    }
  });
});

describe('settings of each centre', () => {
  it('are their own: saving one centre leaves the others at theirs', async () => {
    const other = await makeCentre({ name: 'Other Centre' });
    await save('batch', { size: 12 });
    await save('rejection', { enabled: true });
    expect((await get(path('batch', other), admin.token)).body.data.size).toBe(30);
    expect((await get(path('rejection', other), admin.token)).body.data.enabled).toBe(false);
    expect((await get(path('rejection'), admin.token)).body.data).toEqual({
      enabled: true,
      updated_at: expect.any(String),
      updated_by: 'Settings Admin',
    });
  });

  it("are read and saved only for the user's centres; another centre is not found", async () => {
    const other = await makeCentre({ name: 'Other Centre' });
    const local = await makePanelUser({ permissions: ['settings.view', 'settings.edit'] }, { centres: [centre] });
    expect((await put(path('batch'), local.token, { size: 9 })).status).toBe(200);
    expect((await get(path('batch'), local.token)).body.data.size).toBe(9);
    for (const res of [await get(path('batch', other), local.token), await put(path('batch', other), local.token, { size: 9 })])
      expect([res.status, res.body.message]).toEqual([404, 'Centre not found']);
    expect((await get(path('batch', UNKNOWN_ID), admin.token)).status).toBe(404);
    expect((await get(path('batch', 'nope'), admin.token)).status).toBe(404);
    /* Read-only: settings.view without settings.edit. */
    const reader = await makePanelUser({ permissions: ['settings.view'] }, { centres: [centre] });
    expect((await get(path('help'), reader.token)).status).toBe(200);
    expect((await put(path('rejection'), reader.token, { enabled: true })).status).toBe(403);
    const nobody = await makePanelUser({ permissions: ['students.view'] });
    expect((await get(path('help'), nobody.token)).status).toBe(403);
  });

  it("GET /manage/settings/batch-sizes lists the size at each of the user's centres", async () => {
    const other = await makeCentre({ name: 'Other Centre' });
    await save('batch', { size: 12 });
    expect((await get('/manage/settings/batch-sizes', admin.token)).body.data).toEqual({
      centres: [
        { centre_id: centre, name: 'Main Centre', size: 12 },
        { centre_id: other, name: 'Other Centre', size: 30 },
      ],
      district_required: true,
    });
    const local = await makePanelUser({ permissions: ['batches.create'] }, { centres: [other] });
    expect((await get('/manage/settings/batch-sizes', local.token)).body.data.centres).toEqual([
      { centre_id: other, name: 'Other Centre', size: 30 },
    ]);
    const none = await makePanelUser({ permissions: ['students.view'] });
    expect((await get('/manage/settings/batch-sizes', none.token)).status).toBe(403);
  });
});

describe('support contact', () => {
  const body = {
    message: 'Write to {email} or call {mobile} for help.',
    email: 'Office@Example.test',
    mobile: '+91 85300 92236',
  };

  it('is the standard line with the configured contacts until it is saved', async () => {
    expect(await read('support')).toEqual({
      message:
        'If you have any query related to your registration, you can contact us on email ID {email} or mobile number {mobile}.',
      email: 'help@example.test',
      mobile: '9000000001',
      updated_at: null,
      updated_by: null,
    });
    const res = await save('support', body);
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Support contact saved');
    expect(res.body.data).toEqual({
      ...body,
      email: 'office@example.test',
      updated_at: expect.any(String),
      updated_by: 'Settings Admin',
    });
    expect(await read('support')).toEqual(res.body.data);
    /* Without placeholders the contacts may be empty. */
    const plain = await save('support', { message: 'Please visit your nearest center for help.', email: ' ', mobile: null });
    expect(plain.body.data).toMatchObject({ email: null, mobile: null });
    expect((await save('support', { message: 'Please visit your nearest center.' })).body.data).toMatchObject({
      email: null,
      mobile: null,
    });
    const log = await audits('edp.settings.support');
    expect(log).toHaveLength(3);
    expect(JSON.stringify(log)).not.toContain('office@');
  });

  it('needs what its message names', async () => {
    expect(detailsOf(await save('support', { message: body.message, email: '', mobile: '' }))).toEqual([
      { field: 'body.email', message: 'Email is required because the message uses {email}' },
      { field: 'body.mobile', message: 'Mobile is required because the message uses {mobile}' },
    ]);
    expect(detailsOf(await save('support', { message: 'Short', email: 'nope', mobile: 'call us' }))).toEqual([
      { field: 'body.message', message: 'Message must be at least 10 characters' },
      { field: 'body.email', message: 'Enter a valid email address' },
      { field: 'body.mobile', message: 'Enter a valid phone number, e.g. 8530092236 or +91 85300 92236' },
    ]);
    expect(detailsOf(await save('support', {}))).toEqual([{ field: 'body.message', message: 'Message is required' }]);
    expect(detailsOf(await save('support', { ...body, message: 'x'.repeat(501) }))[0]).toEqual({
      field: 'body.message',
      message: 'Message must be at most 500 characters',
    });
    expect(fieldsOf(await save('support', { ...body, message: 'Write to us \u0000 now' }))).toEqual(['body.message']);
    expect(fieldsOf(await save('support', { ...body, phone: '1' }))).toEqual(['body.phone']);
    expect((await read('support')).updated_at).toBe(null);
  });
});

describe('welcome message', () => {
  const body = {
    enabled: true,
    title: 'Congratulations, you are registered!',
    message: 'Your mobile number is verified.\nFill in the form in three steps and upload your documents.',
    button_label: 'Start my form',
  };

  it('is the standard text until it is saved; switched off, the wording is kept', async () => {
    const first = await read('welcome');
    expect(first).toEqual({
      enabled: true,
      title: 'Congratulations! Your account is created',
      message: expect.stringContaining('3 Month Internship Placement Program account is ready'),
      button_label: '',
      updated_at: null,
      updated_by: null,
    });
    const res = await save('welcome', body);
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Welcome message saved');
    expect(res.body.data).toEqual({ ...body, updated_at: expect.any(String), updated_by: 'Settings Admin' });
    expect(await read('welcome')).toEqual(res.body.data);
    const off = await save('welcome', { ...body, enabled: false, button_label: '' });
    expect(off.body.data).toMatchObject({ enabled: false, title: body.title, button_label: '' });
    expect((await save('welcome', { title: body.title, message: body.message })).body.data).toMatchObject({
      enabled: true,
      button_label: '',
    });
    expect(await audits('edp.settings.welcome')).toHaveLength(3);
  });

  it('checks its texts', async () => {
    expect(detailsOf(await save('welcome', { title: 'Hi', message: 'too short' }))).toEqual([
      { field: 'body.title', message: 'Title must be at least 3 characters' },
      { field: 'body.message', message: 'Message must be at least 10 characters' },
    ]);
    expect(
      detailsOf(
        await save('welcome', {
          enabled: 'yes',
          title: 'x'.repeat(121),
          message: 'x'.repeat(1001),
          button_label: 'x'.repeat(61),
        }),
      ),
    ).toEqual([
      { field: 'body.enabled', message: 'enabled must be true or false' },
      { field: 'body.title', message: 'Title must be at most 120 characters' },
      { field: 'body.message', message: 'Message must be at most 1000 characters' },
      { field: 'body.button_label', message: 'Button label must be at most 60 characters' },
    ]);
  });
});

describe('Help button', () => {
  const fields = [
    { label: 'Contact Number', value: '8530092236' },
    { label: 'Email ID', value: 'help@example.test' },
    { label: 'WhatsApp', value: '9876543210' },
    { label: 'Office hours', value: 'Monday to Friday, 10 am to 6 pm' },
  ];
  const body = { enabled: true, title: 'Need any help?', intro: 'The programme office is happy to help.', fields };

  it('shows the configured contacts until it is saved, and keeps complete rows only', async () => {
    expect(await read('help')).toEqual({
      enabled: true,
      title: 'Need help?',
      intro: 'For any query about your registration, you can contact the programme office.',
      fields: [
        { label: 'Contact Number', value: '9000000001' },
        { label: 'Email ID', value: 'help@example.test' },
      ],
      updated_at: null,
      updated_by: null,
    });
    Object.assign(config.support, { email: null, mobile: null });
    expect((await read('help')).fields).toEqual([]);
    const res = await save('help', body);
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Help contact saved');
    expect(res.body.data).toEqual({ ...body, updated_at: expect.any(String), updated_by: 'Settings Admin' });
    /* The page sends its four rows, blank ones included. */
    const blank = { label: '', value: ' ' };
    const trimmed = await save('help', { ...body, fields: [fields[0], blank, fields[1], blank] });
    expect(trimmed.body.data.fields).toEqual([fields[0], fields[1]]);
    expect((await read('help')).fields).toEqual([fields[0], fields[1]]);
    /* Switched off, it may be empty. */
    expect((await save('help', { ...body, enabled: false, fields: [] })).body.data).toMatchObject({ enabled: false, fields: [] });
    expect((await save('help', { fields: [fields[0]] })).body.data).toMatchObject({
      enabled: true,
      title: 'Need help?',
      intro: '',
    });
  });

  it('names the half-filled rows as they are on the screen', async () => {
    const half = await save('help', {
      title: 'Need help?',
      fields: [{ label: '', value: '' }, { label: 'Contact Number' }, { value: 'help@example.test' }],
    });
    expect(half.status).toBe(422);
    expect(detailsOf(half)).toEqual([
      { field: 'body.fields.1.value', message: 'Value is required when a field name is given' },
      { field: 'body.fields.2.label', message: 'Field name is required when a value is given' },
      { field: 'body.fields', message: 'Add at least one contact detail to show in the Help panel' },
    ]);
    expect(detailsOf(await save('help', { ...body, fields: [] }))).toEqual([
      { field: 'body.fields', message: 'Add at least one contact detail to show in the Help panel' },
    ]);
    expect(detailsOf(await save('help', { ...body, fields: [...fields, { label: 'Fifth', value: 'row' }] }))[0]).toEqual({
      field: 'body.fields',
      message: 'At most 4 fields can be shown',
    });
    expect(
      detailsOf(
        await save('help', {
          title: 'x',
          intro: 'x'.repeat(301),
          fields: [{ label: 'x'.repeat(61), value: 'x'.repeat(201) }],
        }),
      ),
    ).toEqual([
      { field: 'body.title', message: 'Title must be at least 2 characters' },
      { field: 'body.intro', message: 'Intro must be at most 300 characters' },
      { field: 'body.fields.0.label', message: 'Field name must be at most 60 characters' },
      { field: 'body.fields.0.value', message: 'Value must be at most 200 characters' },
    ]);
    expect((await read('help')).updated_at).toBe(null);
  });
});
