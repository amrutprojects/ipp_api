import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { one, pool } from '../../src/db/pool';
import { DISABILITY_ABOVE_40 } from '../../src/program/constants';
import { loadProgram } from '../../src/program/masters';
import { closeDatabase, resetDatabase } from '../helpers/db';
import {
  activeDocuments,
  districtId,
  makeAccount,
  makeApplication,
  makeBatch,
  makeCentre,
  makePanelUser,
  optionId,
  request,
  type TestApplication,
  type TestPanelUser,
} from '../helpers/factory';
import { FINAL_NO_FOLLOW_UP } from '../../src/modules/panel/follow-ups.service';
import { applicationRow, audits, detailsOf, fieldsOf, get, patch, post, put, setStage, UNKNOWN_ID } from './helpers';

afterAll(closeDatabase);

interface Row {
  id: string;
  email: string;
  stage: string;
  [key: string]: unknown;
}
const list = (token: string, query = '') => get(`/manage/applicants${query}`, token);
const ids = async (token: string, query: string) => {
  const res = await list(token, query);
  expect([query, res.status]).toEqual([query, 200]);
  return (res.body.data as Row[]).map((r) => r.id).sort();
};
const sorted = (...students: { id: string }[]) => students.map((s) => s.id).sort();

describe('counts, filters and the list', () => {
  let admin: TestPanelUser;
  let viewer: TestPanelUser;
  let centre: string;
  let puneCentre: string;
  let pending: { id: string };
  let verified: { id: string };
  let basic: TestApplication;
  let main: TestApplication;
  let submitted: TestApplication;
  let ready: TestApplication;
  let waiting: TestApplication;
  let division: TestApplication;
  let returned: TestApplication;
  let approved: TestApplication;
  let batchId: string;

  beforeAll(async () => {
    await resetDatabase();
    admin = await makePanelUser('CENTRE', { name: 'Program Auditor' });
    viewer = await makePanelUser('VIEWER');
    centre = await makeCentre({ name: 'Nashik Center' });
    puneCentre = await makeCentre({ name: 'Pune Center', district: 'PUN', active: false });
    batchId = await makeBatch({ centre, by: admin, name: 'Nashik Batch 1', size: 3 });
    const o = { centre, by: admin, batch: batchId };
    pending = await makeAccount({ verified: false, email: 'pending@example.test' });
    verified = await makeAccount({ first_name: 'Zeenat', last_name: 'Verified' });
    basic = await makeApplication('BASIC_DONE', { ...o, account: { email: 'stepone@example.test' } });
    main = await makeApplication('MAIN_DONE', o);
    submitted = await makeApplication('SUBMITTED', {
      ...o,
      account: { first_name: 'Kavya', last_name: 'Jadhav', mobile: '9765412345' },
      values: { district_id: await districtId('PUN'), centre_id: puneCentre, caste_id: await optionId('CASTE', 'SAR02') },
    });
    ready = await makeApplication('VERIFIED_DOCS', o);
    waiting = await makeApplication('BATCH', o);
    division = await makeApplication('DIVISION', o);
    returned = await makeApplication('RETURNED', o);
    approved = await makeApplication('APPROVED', o);
  });

  it('counts every student by stage, follow-up and approval, whatever is filtered', async () => {
    expect((await post(`/manage/applicants/${verified.id}/follow-ups`, admin.token, { status: 'CALLED' })).status).toBe(201);
    expect((await post(`/manage/applicants/${verified.id}/follow-ups`, admin.token, { status: 'SECOND_CALL' })).status).toBe(201);
    const deleted = await makeAccount();
    await pool.query(`UPDATE student_accounts SET deleted_at = now() WHERE id = $1`, [deleted.id]);
    const res = await get('/manage/summary', viewer.token);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      total: 10,
      /* The old online sign-ups count in the total, with no tile of their own. */
      counts: { VERIFIED: 2, CENTRE_ADDED: 0, BASIC_DONE: 1, MAIN_DONE: 1, SUBMITTED: 6 },
      stages: [
        { code: 'CENTRE_ADDED', label: 'Added at the centre – form not started', count: 0 },
        { code: 'BASIC_DONE', label: 'Step 1 filled (Basic Details)', count: 1 },
        { code: 'MAIN_DONE', label: 'Step 2 filled (Main Form)', count: 1 },
        { code: 'SUBMITTED', label: 'Form submitted', count: 6 },
      ],
      follow_ups: { NONE: 9, PENDING: 0, CALLED: 0, SECOND_CALL: 1, FORM_FILLED: 0 },
      approvals: {
        AWAITING: 3,
        RETURNED: 1,
        WITH_CANDIDATE: 0,
        BATCH: 1,
        DIVISION: 1,
        COEP: 0,
        HEAD_OFFICE: 0,
        ADMIN: 0,
        APPROVED: 1,
      },
    });
  });

  it('offers the choices of the filters', async () => {
    await pool.query(`UPDATE program_options SET is_active = false WHERE kind = 'CASTE' AND code = 'SAR03'`);
    await pool.query(`UPDATE districts SET is_active = false WHERE code = 'AKO'`);
    const data = (await get('/manage/filters', viewer.token)).body.data;
    expect(Object.keys(data).sort()).toEqual(['categories', 'centres', 'districts', 'follow_ups', 'genders', 'stages', 'technologies']);
    /* The genders of Masters → Dropdown lists → GENDER. */
    expect(data.genders).toEqual([
      { id: await optionId('GENDER', 'Male'), name: 'Male' },
      { id: await optionId('GENDER', 'Female'), name: 'Female' },
      { id: await optionId('GENDER', 'Transgender'), name: 'Transgender' },
    ]);
    /* The follow-up statuses of Masters → Dropdown lists → Follow-up status, in order. */
    expect(data.follow_ups).toEqual([
      { code: 'PENDING', label: 'Pending follow-up' },
      { code: 'CALLED', label: 'Follow-up call' },
      { code: 'SECOND_CALL', label: 'Second follow-up' },
      { code: 'FORM_FILLED', label: 'Form filled' },
    ]);
    /* The technologies by name, in their order. */
    expect(data.technologies[0]).toEqual({
      id: await optionId('TECHNOLOGY', 'T01'),
      name: 'Data Analytics & Business Intelligence',
    });
    expect(data.technologies.map((t: { name: string }) => t.name)).toContain('Web Design & Development');
    expect(data.districts).toHaveLength(35);
    expect(data.districts[0]).toEqual({ id: await districtId('AHL'), name: 'Ahilyanagar' });
    const names = data.districts.map((d: { name: string }) => d.name);
    expect(names).toEqual([...names].sort());
    /* The castes by their Marathi names, also one switched off. */
    expect(data.categories).toEqual([
      { id: await optionId('CASTE', 'SAR01'), name: 'मराठा' },
      { id: await optionId('CASTE', 'SAR02'), name: 'मराठा-कुणबी' },
      { id: await optionId('CASTE', 'SAR03'), name: 'कुणबी-मराठा' },
    ]);
    expect(data.centres).toEqual([
      { id: centre, name: 'Nashik Center' },
      { id: puneCentre, name: 'Pune Center' },
    ]);
    expect(data.stages).toEqual([
      { code: 'CENTRE_ADDED', label: 'Added at the centre – form not started' },
      { code: 'BASIC_DONE', label: 'Step 1 filled' },
      { code: 'MAIN_DONE', label: 'Step 2 filled' },
      { code: 'AUDITOR', label: 'Submitted: with the Auditor' },
      { code: 'RETURNED', label: 'Sent back to the Auditor' },
      { code: 'BATCH', label: 'Approved: waiting for a batch' },
      { code: 'DIVISION', label: 'With Divisional Officer' },
      { code: 'COEP', label: 'With COEP' },
      { code: 'HEAD_OFFICE', label: 'With Head Office' },
      /* No "With Super Admin (final approval)": that stage is no longer reached. */
      { code: 'APPROVED', label: 'Final approved' },
    ]);
  });

  it('lists every account, newest first, page by page', async () => {
    const all = await list(viewer.token);
    expect(all.body.meta).toEqual({ page: 1, limit: 25, total: 10, totalPages: 1 });
    expect((all.body.data as Row[]).map((r) => r.id)).toEqual([
      approved.student.id,
      returned.student.id,
      division.student.id,
      waiting.student.id,
      ready.student.id,
      submitted.student.id,
      main.student.id,
      basic.student.id,
      verified.id,
      pending.id,
    ]);
    const second = await list(viewer.token, '?page=2&limit=4');
    expect(second.body.meta).toEqual({ page: 2, limit: 4, total: 10, totalPages: 3 });
    expect((second.body.data as Row[]).map((r) => r.id)).toEqual((all.body.data as Row[]).slice(4, 8).map((r) => r.id));
    /* A page beyond the end is empty, with the real number of pages (never 0). */
    const beyond = await list(viewer.token, '?page=9&limit=4');
    expect(beyond.body).toMatchObject({ data: [], meta: { page: 9, limit: 4, total: 10, totalPages: 3 } });
    expect((await list(viewer.token, '?name=nobody')).body.meta).toEqual({ page: 1, limit: 25, total: 0, totalPages: 1 });
    const oldest = await list(viewer.token, '?sortBy=createdAt&sortOrder=asc&limit=2');
    expect((oldest.body.data as Row[]).map((r) => r.id)).toEqual([pending.id, verified.id]);
  });

  it('shows everything of a row', async () => {
    const row = (await list(viewer.token, `?search=${encodeURIComponent('kavya jadhav')}`)).body.data[0];
    const p = await applicationRow(submitted.student.id);
    const { registration_code, registration_number } = (await one<{ registration_code: string; registration_number: string }>(
      `SELECT registration_code, registration_number FROM applications WHERE id = $1`,
      [p.id],
    ))!;
    expect(row).toEqual({
      id: submitted.student.id,
      name: 'Kavya Ramesh Testkar Jadhav',
      email: submitted.student.email,
      mobile_number: '9765412345',
      stage: 'SUBMITTED',
      stage_label: 'Form submitted',
      account_created_at: expect.any(String),
      otp_verified_at: expect.any(String),
      last_login_at: null,
      basic_completed_at: expect.any(String),
      main_completed_at: expect.any(String),
      submitted_at: expect.any(String),
      registration_id: registration_code,
      registration_number,
      district_id: await districtId('PUN'),
      district: 'Pune',
      category: 'मराठा-कुणबी',
      technology: 'Data Analytics & Business Intelligence',
      centre: 'Pune Center',
      centre_id: puneCentre,
      documents: { uploaded: (await activeDocuments()).length, verified: 0 },
      documents_verified: false,
      final_verified: false,
      last_activity_at: expect.any(String),
      follow_up: null,
      can_approve: false,
      can_batch: false,
      returned_at: null,
      can_delete: true,
      approval: {
        stage: null,
        stage_label: null,
        stage_updated_at: null,
        approved_at: null,
        approved_by: null,
        last_event: null,
        register_id: null,
        batch: null,
        reason_required: false,
        /* Submitted, never decided: nothing to clear, in no batch. */
        actions: {
          clear_history: { allowed: false, reason: 'There is no approval or rejection history to clear.' },
          change_batch: { allowed: false, reason: 'This application is not in a batch.' },
        },
      },
    });
    expect(row.registration_id).toMatch(/^IPP-\d{6}$/);

    const rows = new Map(((await list(viewer.token)).body.data as Row[]).map((r) => [r.id, r]));
    /* A draft, and an account without a form, have no approval. */
    for (const s of [pending, verified, basic.student, main.student])
      expect(rows.get(s.id)).toMatchObject({
        approval: null,
        registration_id: null,
        submitted_at: null,
        can_approve: false,
        can_batch: false,
        documents: { uploaded: 0, verified: 0 },
      });
    expect(rows.get(pending.id)).toMatchObject({
      stage: 'VERIFIED',
      otp_verified_at: null,
      district: null,
      technology: null,
      centre: null,
      centre_id: null,
    });
    expect(rows.get(verified.id)).toMatchObject({ stage: 'VERIFIED', stage_label: 'Form not started' });
    expect(rows.get(basic.student.id)).toMatchObject({ stage: 'BASIC_DONE', main_completed_at: null, district: 'Nashik' });
    expect(rows.get(main.student.id)).toMatchObject({ stage: 'MAIN_DONE', stage_label: 'Step 2 filled (Main Form)' });

    expect(rows.get(ready.student.id)).toMatchObject({
      can_approve: true,
      can_batch: false,
      documents_verified: true,
      approval: { stage: null },
    });
    expect(rows.get(waiting.student.id)).toMatchObject({
      can_approve: false,
      can_batch: true,
      approval: {
        stage: 'BATCH',
        stage_label: 'Approved: waiting for a batch',
        approved_at: expect.any(String),
        approved_by: 'Program Auditor',
        last_event: {
          action: 'APPROVE',
          from: { stage: 'AUDITOR', name: 'Auditor' },
          to: { stage: 'BATCH', name: 'Batch' },
          /* The Auditor's approval reason. */
          reason: 'Every document checked',
          by: 'Program Auditor',
          at: expect.any(String),
        },
        register_id: null,
        batch: null,
      },
    });
    expect(rows.get(division.student.id)).toMatchObject({
      can_approve: false,
      can_batch: false,
      approval: { stage: 'DIVISION', stage_label: 'With Divisional Officer', batch: { id: batchId, name: 'Nashik Batch 1' } },
    });
    /* Sent back: with the Auditor again, still in the batch. */
    expect(rows.get(returned.student.id)).toMatchObject({
      can_approve: true,
      can_batch: false,
      approval: {
        stage: null,
        stage_label: null,
        approved_at: null,
        approved_by: null,
        last_event: {
          action: 'REJECT',
          from: { stage: 'DIVISION', name: 'Divisional Officer' },
          to: { stage: 'AUDITOR', name: 'Auditor' },
          reason: 'Photo is not clear',
          by: 'Test Officer',
        },
        batch: { id: batchId },
      },
    });
    const final = rows.get(approved.student.id)!;
    expect(final).toMatchObject({ final_verified: true, approval: { stage: 'APPROVED', stage_label: 'Final approved' } });
    expect((final.approval as { register_id: string }).register_id).toBe(final.registration_id);
  });

  it('filters by stage, approval, documents and the final verification', async () => {
    const T = viewer.token;
    expect(await ids(T, '?stage=SUBMITTED')).toEqual(
      sorted(...[submitted, ready, waiting, division, returned, approved].map((a) => a.student)),
    );
    expect(await ids(T, '?stage=BASIC_DONE')).toEqual([basic.student.id]);
    expect(await ids(T, '?application_stage=VERIFIED')).toEqual(sorted(pending, verified));
    expect(await ids(T, '?application_stage=MAIN_DONE')).toEqual([main.student.id]);
    expect(await ids(T, '?application_stage=AUDITOR')).toEqual(sorted(submitted.student, ready.student, returned.student));
    expect(await ids(T, '?application_stage=RETURNED')).toEqual([returned.student.id]);
    expect(await ids(T, '?application_stage=BATCH')).toEqual([waiting.student.id]);
    expect(await ids(T, '?application_stage=DIVISION')).toEqual([division.student.id]);
    expect(await ids(T, '?application_stage=COEP')).toEqual([]);
    expect(await ids(T, '?application_stage=APPROVED')).toEqual([approved.student.id]);
    expect(await ids(T, '?approval=AWAITING')).toEqual(sorted(submitted.student, ready.student, returned.student));
    expect(await ids(T, '?approval=RETURNED')).toEqual([returned.student.id]);
    expect(await ids(T, '?approval=BATCH')).toEqual([waiting.student.id]);
    expect(await ids(T, '?documents=VERIFIED')).toEqual(
      sorted(...[ready, waiting, division, returned, approved].map((a) => a.student)),
    );
    expect(await ids(T, '?documents=NOT_VERIFIED')).toEqual(
      sorted(pending, verified, basic.student, main.student, submitted.student),
    );
    expect(await ids(T, '?final=VERIFIED')).toEqual([approved.student.id]);
    expect(await ids(T, '?final=NOT_VERIFIED')).toHaveLength(9);
  });

  it('filters by the form, the name, the mobile number and the follow-up', async () => {
    const T = viewer.token;
    expect(await ids(T, `?district_id=${await districtId('PUN')}`)).toEqual([submitted.student.id]);
    expect(await ids(T, `?caste_id=${await optionId('CASTE', 'SAR02')}`)).toEqual([submitted.student.id]);
    expect(await ids(T, `?centre_id=${puneCentre}`)).toEqual([submitted.student.id]);
    /* By the Technology chosen in the form (kept there as the choice's code). */
    const t01 = await ids(T, `?technology_id=${await optionId('TECHNOLOGY', 'T01')}`);
    expect(t01).toContain(submitted.student.id);
    expect(t01).not.toContain(verified.id);
    expect(await ids(T, `?technology_id=${await optionId('TECHNOLOGY', 'T02')}`)).toEqual([]);
    expect(await ids(T, `?technology_id=${await optionId('TECHNOLOGY', 'T01')}&centre_id=${puneCentre}`)).toEqual([
      submitted.student.id,
    ]);
    expect(await ids(T, '?name=ZEENAT%20ver')).toEqual([verified.id]);
    expect(await ids(T, '?mobile=654123')).toEqual([submitted.student.id]);
    expect(await ids(T, '?follow_up=SECOND_CALL')).toEqual([verified.id]);
    /* Only the latest follow-up counts. */
    expect(await ids(T, '?follow_up=CALLED')).toEqual([]);
    expect(await ids(T, '?follow_up=NONE')).toHaveLength(9);
    const [row] = (await list(T, '?follow_up=SECOND_CALL')).body.data;
    expect(row.follow_up).toEqual({
      status: 'SECOND_CALL',
      status_label: 'Second follow-up',
      note: null,
      at: expect.any(String),
      by: 'Program Auditor',
    });
    /* All together, and blank ones are the same as none. */
    expect(await ids(T, `?district_id=${await districtId('PUN')}&name=kavya&stage=SUBMITTED&final=NOT_VERIFIED`)).toEqual([
      submitted.student.id,
    ]);
    expect(await ids(T, `?district_id=${await districtId('PUN')}&name=zeenat`)).toEqual([]);
    expect(
      await ids(
        T,
        '?name=&mobile=&district_id=&documents=&final=&application_stage=&stage=&follow_up=&approval=&search=&page=&limit=',
      ),
    ).toHaveLength(10);
  });

  it('filters by the day the account was created (India time), both days included', async () => {
    const T = viewer.token;
    /* 1 Dec 23:30 and 2 Dec 00:15 in India are both 1 Dec in UTC; 3 Dec 23:59 India is 3 Dec. */
    const at = async (s: { id: string }, isoUtc: string) =>
      pool.query(`UPDATE student_accounts SET created_at = $2 WHERE id = $1`, [s.id, isoUtc]);
    /* Everyone else long before. */
    await pool.query(`UPDATE student_accounts SET created_at = '2026-01-10T06:00:00Z'`);
    await at(pending, '2026-12-01T18:00:00Z');
    await at(verified, '2026-12-01T18:45:00Z');
    await at(submitted.student, '2026-12-03T18:29:00Z');
    expect(await ids(T, '?created_from=2026-12-01&created_to=2026-12-01')).toEqual([pending.id]);
    expect(await ids(T, '?created_from=2026-12-02&created_to=2026-12-02')).toEqual([verified.id]);
    expect(await ids(T, '?created_from=2026-12-01&created_to=2026-12-03')).toEqual(sorted(pending, verified, submitted.student));
    expect(await ids(T, '?created_from=2026-12-04')).toEqual([]);
    /* One side only. */
    expect(await ids(T, '?created_from=2026-12-02')).toEqual(sorted(verified, submitted.student));
    expect(await ids(T, '?created_to=2026-11-30')).toHaveLength(7);
    expect(await ids(T, '?created_to=2026-12-01')).toHaveLength(8);
    /* With the other filters. */
    expect(await ids(T, `?created_from=2026-12-01&created_to=2026-12-03&district_id=${await districtId('PUN')}`)).toEqual([
      submitted.student.id,
    ]);
    /* Blank is the same as none. */
    expect(await ids(T, '?created_from=&created_to=')).toHaveLength(10);
    /* Wrong dates, and an end before the start. */
    expect(detailsOf(await list(T, '?created_from=2026-02-30&created_to=x'))).toEqual([
      { field: 'query.created_from', message: 'Enter a valid start date' },
      { field: 'query.created_to', message: 'Enter a valid end date' },
    ]);
    expect(detailsOf(await list(T, '?created_from=2026-12-03&created_to=2026-12-01'))).toEqual([
      { field: 'query.created_to', message: 'End date must be on or after the start date' },
    ]);
  });

  it('searches name, email, mobile and registration ID; wildcards are literal', async () => {
    const T = viewer.token;
    expect(await ids(T, '?search=pending@')).toEqual([pending.id]);
    expect(await ids(T, '?search=KAVYA')).toEqual([submitted.student.id]);
    expect(await ids(T, '?search=97654123')).toEqual([submitted.student.id]);
    const code = (await list(T, '?name=kavya')).body.data[0].registration_id as string;
    expect(await ids(T, `?search=${code.toLowerCase()}`)).toEqual([submitted.student.id]);
    expect(await ids(T, '?search=%25')).toEqual([]);
    expect(await ids(T, '?search=_')).toEqual([]);
    /* With the middle part, also without it: the form's Father Name, not the account's middle name. */
    await pool.query(`UPDATE student_accounts SET middle_name = 'Suresh' WHERE id = $1`, [submitted.student.id]);
    expect(await ids(T, '?search=kavya%20ramesh%20testkar%20jad')).toEqual([submitted.student.id]);
    expect(await ids(T, '?search=suresh')).toEqual([]);
    expect(await ids(T, '?search=kavya%20jad')).toEqual([submitted.student.id]);
    expect(await ids(T, '?name=kavya%20jad')).toEqual([submitted.student.id]);
    expect((await list(T, '?search=kavya')).body.data[0].name).toBe('Kavya Ramesh Testkar Jadhav');
  });

  it('filters by the Gender chosen in the form (kept there as the choice\'s code)', async () => {
    const T = viewer.token;
    const male = await optionId('GENDER', 'Male');
    await pool.query(`UPDATE applications SET data = jsonb_set(data, '{gender}', '"Male"') WHERE account_id = $1`, [submitted.student.id]);
    try {
      expect(await ids(T, `?gender_id=${male}`)).toEqual([submitted.student.id]);
      const female = await ids(T, `?gender_id=${await optionId('GENDER', 'Female')}`);
      expect(female.length).toBeGreaterThan(0);
      expect(female).not.toContain(submitted.student.id);
      /* An account without a form has no gender. */
      expect(female).not.toContain(pending.id);
      expect(await ids(T, `?gender_id=${await optionId('GENDER', 'Transgender')}`)).toEqual([]);
      expect(await ids(T, `?gender_id=${male}&district_id=${await districtId('PUN')}`)).toEqual([submitted.student.id]);
    } finally {
      await pool.query(`UPDATE applications SET data = jsonb_set(data, '{gender}', '"Female"') WHERE account_id = $1`, [submitted.student.id]);
    }
    const bad = await list(T, '?gender_id=x');
    expect(bad.status).toBe(422);
    expect(fieldsOf(bad)).toEqual(['query.gender_id']);
  });

  it('filters by the form\'s "Is Candidate Disability Above 40% ?" answer (Yes or No); a form without it matches neither', async () => {
    const T = viewer.token;
    const answer = (id: string, key: string, v: string) =>
      pool.query(`UPDATE applications SET data = jsonb_set(data, ARRAY[$2], to_jsonb($3::text)) WHERE account_id = $1`, [id, key, v]);
    /* The test forms have no answer to it (tests/helpers/factory.ts): one says Yes, one No. */
    await answer(submitted.student.id, DISABILITY_ABOVE_40, 'Yes');
    await answer(ready.student.id, DISABILITY_ABOVE_40, 'No');
    /* "Person with Disability" (disability_status) is another question: its Yes is not this one's. */
    await answer(ready.student.id, 'disability_status', 'Yes');
    try {
      expect(await ids(T, '?disability=Yes')).toEqual([submitted.student.id]);
      /* An account without a form, and a form without the answer, match neither. */
      expect(await ids(T, '?disability=No')).toEqual([ready.student.id]);
      /* All: every account, those whose form never asked it too. */
      expect((await ids(T, '?disability=')).length).toBe((await ids(T, '')).length);
      expect(await ids(T, `?disability=Yes&district_id=${await districtId('PUN')}`)).toEqual([submitted.student.id]);
      /* The export follows the same filter. */
      const xlsx = await get(`/manage/applicants/export.xlsx?disability=No`, admin.token);
      expect(xlsx.status).toBe(200);
    } finally {
      await pool.query(`UPDATE applications SET data = data - $2::text WHERE account_id = ANY($1)`, [
        [submitted.student.id, ready.student.id],
        DISABILITY_ABOVE_40,
      ]);
      await answer(ready.student.id, 'disability_status', 'No');
    }
    for (const wrong of ['yes', 'Maybe']) {
      const bad = await list(T, `?disability=${wrong}`);
      expect(bad.status).toBe(422);
      expect(fieldsOf(bad)).toEqual(['query.disability']);
    }
  });

  it('refuses wrong filters with the field that is wrong', async () => {
    const bad = await list(
      viewer.token,
      '?mobile=abc&district_id=x&caste_id=x&technology_id=x&centre_id=x&documents=MAYBE&final=x&stage=x&application_stage=SUBMITTED&follow_up=x-y&approval=x&page=0&limit=101&sortBy=email',
    );
    expect(bad.status).toBe(422);
    expect(fieldsOf(bad)).toEqual(
      [
        'application_stage',
        'approval',
        'caste_id',
        'centre_id',
        'district_id',
        'documents',
        'final',
        'follow_up',
        'limit',
        'mobile',
        'page',
        'sortBy',
        'stage',
        'technology_id',
      ].map((f) => `query.${f}`),
    );
    expect(detailsOf(await list(viewer.token, '?mobile=98x'))).toEqual([
      { field: 'query.mobile', message: 'Mobile number must be digits' },
    ]);
    expect(fieldsOf(await list(viewer.token, `?search=${'x'.repeat(101)}`))).toEqual(['query.search']);
    expect(fieldsOf(await list(viewer.token, `?name=${'x'.repeat(101)}`))).toEqual(['query.name']);
    /* What the database would refuse is refused here, never a 500. */
    expect(fieldsOf(await list(viewer.token, '?search=a%00b&name=%00'))).toEqual(['query.name', 'query.search']);
    expect(fieldsOf(await list(viewer.token, '?page=1e300'))).toEqual(['query.page']);
    /* Unknown parameters are ignored. */
    expect((await list(viewer.token, '?colour=red')).status).toBe(200);
  });
});

describe('last activity', () => {
  it('is what the student did last: made the account, verified it, signed in or changed the form', async () => {
    await resetDatabase();
    const admin = await makePanelUser('CENTRE');
    const centre = await makeCentre();
    const { student, applicationId } = await makeApplication('SUBMITTED', { centre, by: admin });
    const at = async () => (await list(admin.token)).body.data[0].last_activity_at as string;
    const set = async (account: Record<string, string | null>, active: string) => {
      await pool.query(`UPDATE student_accounts SET created_at = $2, verified_at = $3, last_login_at = $4 WHERE id = $1`, [
        student.id,
        account.created,
        account.verified,
        account.login,
      ]);
      await pool.query(`UPDATE applications SET student_active_at = $2 WHERE id = $1`, [applicationId, active]);
    };
    const [d1, d2, d3, d4] = [1, 2, 3, 4].map((d) => `2026-06-0${d}T10:00:00.000Z`) as [string, string, string, string];
    await set({ created: d1, verified: d2, login: null }, d1);
    expect(await at()).toBe(d2);
    await set({ created: d1, verified: d2, login: d4 }, d3);
    expect(await at()).toBe(d4);
    await set({ created: d1, verified: d2, login: d3 }, d4);
    expect(await at()).toBe(d4);
    /* Not what the panel does. */
    await post(`/manage/applicants/${student.id}/follow-ups`, admin.token, { status: 'CALLED' });
    await post(`/manage/applicants/${student.id}/documents/PHOTO/verify`, admin.token, { verified: true });
    const edit = await put(`/manage/applicants/${student.id}/form`, admin.token, { data: { landmark: 'Near the temple' } });
    expect(edit.status).toBe(200);
    expect(await at()).toBe(d4);
  });
});

describe('GET /manage/applicants/:id', () => {
  let admin: TestPanelUser;
  let viewer: TestPanelUser;
  let centre: string;
  beforeEach(async () => {
    await resetDatabase();
    admin = await makePanelUser('CENTRE', { name: 'Program Auditor' });
    viewer = await makePanelUser('VIEWER');
    centre = await makeCentre({ name: 'Nashik Center' });
  });
  const view = (id: string, token = viewer.token) => get(`/manage/applicants/${id}`, token);

  it('shows a submitted student in full, the Aadhaar only masked', async () => {
    const s = await makeApplication('RETURNED', {
      centre,
      by: admin,
      batch: await makeBatch({ centre, by: admin, name: 'Batch A' }),
      account: { first_name: 'Kavya', last_name: 'Jadhav' },
      values: {
        disability_status: 'Yes',
        disability_type: 'Locomotor',
        disability_certificate_number: 'UDID1234',
        taluka: 'Haveli',
      },
    });
    const res = await view(s.student.id, admin.token);
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(Object.keys(d).sort()).toEqual(
      [
        'account',
        'status',
        'steps',
        'registration',
        'aadhaar',
        'form',
        'display',
        'view_fields',
        'documents',
        'documents_verified',
        'edits',
        'can_edit',
        'locked_fields',
        'returned',
        'approval',
        'history',
        'active_rejection',
        'history_clears',
      ].sort(),
    );
    expect(d.account).toEqual({
      id: s.student.id,
      name: 'Kavya Ramesh Testkar Jadhav',
      email: s.student.email,
      mobile_number: s.student.mobile,
      created_at: expect.any(String),
      email_verified_at: expect.any(String),
      last_login_at: null,
      added_at_centre: false,
    });
    expect(d.status).toBe('SUBMITTED');
    expect(d.steps).toEqual({
      basic_completed_at: expect.any(String),
      main_completed_at: expect.any(String),
      submitted_at: expect.any(String),
    });
    expect(d.registration).toEqual({
      registration_id: expect.stringMatching(/^IPP-\d{6}$/),
      registration_number: expect.stringMatching(/^\d{16}$/),
    });
    /* The Aadhaar number in full, as every login of the panel sees it. */
    expect(d.aadhaar).toBe(s.aadhaar);
    expect(JSON.stringify(d)).not.toContain(`XXXX-XXXX-${s.aadhaar.slice(-4)}`);
    /* Every field of the form is there, also without a value; the email is the account's. */
    expect(Object.keys(d.form)).toHaveLength(36);
    expect(d.form).toMatchObject({
      aadhaar_number: '',
      email: s.student.email,
      disability_type: 'Locomotor',
      landmark: '',
      cgpa_scale: '',
    });
    expect(d.display).toMatchObject({
      caste: 'मराठा',
      course_centre: 'Nashik',
      education: 'BCA',
      centre: 'Nashik Center',
      district: 'Nashik',
      taluka: 'Haveli',
      religion: 'हिंदू',
      technology: 'Data Analytics & Business Intelligence',
      gender: 'Female',
      marital_status: 'Unmarried',
    });
    expect(d.view_fields).toHaveLength(36);
    const fields = new Map((d.view_fields as { key: string }[]).map((f) => [f.key, f]));
    expect(fields.get('caste_id')).toEqual({
      key: 'caste_id',
      step: 1,
      label_en: 'Caste',
      label_mr: 'जात',
      type: 'DROPDOWN',
      value: await optionId('CASTE', 'SAR01'),
      text: 'मराठा',
      custom: false,
    });
    expect(fields.get('aadhaar_number')).toMatchObject({ value: '', text: s.aadhaar });
    expect(fields.get('date_of_birth')).toMatchObject({ value: '2003-04-15', text: '2003-04-15' });

    const codes = await activeDocuments();
    expect(d.documents.map((x: { code: string }) => x.code)).toEqual([
      ...codes.slice(0, 4),
      'APPLICANT_VIDEO',
      ...codes.slice(4),
    ]);
    expect(d.documents[0]).toEqual({
      code: 'PHOTO',
      name: 'Photo',
      name_mr: 'छायाचित्र',
      required: true,
      kind: 'DOCUMENT',
      file: {
        doc_type: 'PHOTO',
        name: 'Photo',
        original_name: 'photo.pdf',
        mime_type: 'application/pdf',
        size_bytes: expect.any(Number),
        uploaded_at: expect.any(String),
      },
      verified: { verified: true, at: expect.any(String), by: 'Program Auditor' },
    });
    expect(d.documents[4]).toMatchObject({
      code: 'APPLICANT_VIDEO',
      required: false,
      kind: 'VIDEO',
      file: null,
      verified: { verified: false, at: null, by: null },
    });
    expect(d.documents_verified).toEqual({ verified: true, at: expect.any(String), by: 'Program Auditor' });
    expect(d).toMatchObject({
      edits: [],
      can_edit: true,
      locked_fields: ['email', 'district_id'],
      approval: { stage: null, batch: { name: 'Batch A' }, last_event: { action: 'REJECT', reason: 'Photo is not clear' } },
    });
    expect(
      d.history.map((e: { action: string; from: { stage: string }; to: { stage: string }; by: string }) => [
        e.action,
        e.from.stage,
        e.to.stage,
        e.by,
      ]),
    ).toEqual([
      ['REJECT', 'DIVISION', 'AUDITOR', 'Test Officer'],
      ['APPROVE', 'BATCH', 'DIVISION', 'Program Auditor'],
      ['APPROVE', 'AUDITOR', 'BATCH', 'Program Auditor'],
    ]);
    expect((await view(s.student.id, viewer.token)).body.data.can_edit).toBe(false);
  });

  it('shows a draft, and an account that has no form yet', async () => {
    const draft = await makeApplication('BASIC_DONE', { centre });
    const d = (await view(draft.student.id)).body.data;
    expect(d).toMatchObject({
      status: 'DRAFT',
      registration: null,
      aadhaar: draft.aadhaar,
      approval: null,
      history: [],
      edits: [],
      can_edit: false,
      locked_fields: ['email'],
      documents_verified: { verified: false, at: null, by: null },
    });
    expect(d.form.father_name).toBe('Ramesh Testkar');
    expect(JSON.stringify(d)).not.toContain(`XXXX-XXXX-${draft.aadhaar.slice(-4)}`);
    const account = await makeAccount();
    const empty = (await view(account.id, admin.token)).body.data;
    expect(empty).toMatchObject({
      status: 'DRAFT',
      steps: { basic_completed_at: null, main_completed_at: null, submitted_at: null },
      registration: null,
      aadhaar: null,
      approval: null,
      history: [],
      edits: [],
      can_edit: false,
      locked_fields: ['email'],
      documents_verified: { verified: false, at: null, by: null },
    });
    expect(empty.form).toMatchObject({
      first_name: account.first_name,
      father_name: '',
      last_name: account.last_name,
      mobile_number: account.mobile,
      email: account.email,
    });
    expect(empty.documents).toHaveLength(10);
    expect(empty.documents.every((x: { file: null; verified: { verified: boolean } }) => !x.file && !x.verified.verified)).toBe(
      true,
    );
    /* Looking changes nothing: no form is made. */
    expect(await one(`SELECT 1 FROM applications WHERE account_id = $1`, [account.id])).toBe(null);
    expect(Object.keys(empty).sort()).toEqual(Object.keys(d).sort());
  });

  it('keeps showing choices, fields and documents that were switched off or deleted since', async () => {
    const s = await makeApplication('VERIFIED_DOCS', { centre, by: admin, values: { gender: 'Female', x_hobby: 'Chess' } });
    await pool.query(`UPDATE program_options SET is_active = false WHERE kind = 'GENDER' AND code = 'Female'`);
    await pool.query(
      `UPDATE program_options SET is_active = false, deleted_at = now() WHERE kind = 'TECHNOLOGY' AND code = 'T01'`,
    );
    await pool.query(`UPDATE program_fields SET is_active = false WHERE key = 'marital_status'`);
    await pool.query(`UPDATE program_fields SET is_active = false WHERE key = 'landmark'`);
    await pool.query(`UPDATE program_documents SET is_active = false WHERE code = 'PHOTO'`);
    await pool.query(`UPDATE centres SET is_active = false, deleted_at = now() WHERE id = $1`, [centre]);
    const d = (await view(s.student.id)).body.data;
    const fields = new Map((d.view_fields as { key: string; text: string }[]).map((f) => [f.key, f.text]));
    expect(fields.get('gender')).toBe('Female');
    expect(fields.get('technology')).toBe('Data Analytics & Business Intelligence');
    expect(fields.get('centre_id')).toBe('Nashik Center');
    /* A switched-off field only with a value; a value without a field only in the form. */
    expect(fields.get('marital_status')).toBe('Unmarried');
    expect(fields.has('landmark')).toBe(false);
    expect(fields.has('x_hobby')).toBe(false);
    expect(d.form.x_hobby).toBe('Chess');
    /* A document no longer asked for is last. */
    expect(d.documents.at(-1)).toMatchObject({
      code: 'PHOTO',
      file: { original_name: 'photo.pdf' },
      verified: { verified: true },
    });
  });

  it('answers 404 for an unknown, malformed or deleted student', async () => {
    const s = await makeApplication('SUBMITTED', { centre });
    await pool.query(`UPDATE student_accounts SET deleted_at = now() WHERE id = $1`, [s.student.id]);
    for (const id of [UNKNOWN_ID, 'abc', s.student.id]) {
      const res = await view(id);
      expect([id, res.status, res.body.message, res.body.error.code]).toEqual([id, 404, 'Student not found', 'NOT_FOUND']);
    }
    expect(await ids(viewer.token, '')).toEqual([]);
  });

  it('says at which stage it can be changed: with the Auditor, not with the officers', async () => {
    const batch = await makeBatch({ centre, by: admin });
    for (const [state, can, locked] of [
      ['SUBMITTED', true, ['email']],
      ['BATCH', true, ['email']],
      ['DIVISION', false, ['email', 'district_id']],
      ['RETURNED', true, ['email', 'district_id']],
      ['APPROVED', false, ['email', 'district_id']],
    ] as const) {
      const s = await makeApplication(state, { centre, by: admin, batch });
      const d = (await view(s.student.id, admin.token)).body.data;
      expect([state, d.can_edit, d.locked_fields]).toEqual([state, can, locked]);
    }
    const coep = await makeApplication('DIVISION', { centre, by: admin, batch });
    await setStage(coep.student.id, 'COEP');
    expect((await view(coep.student.id, admin.token)).body.data).toMatchObject({
      can_edit: false,
      approval: { stage: 'COEP', stage_label: 'With COEP' },
    });
  });
});

describe('follow-ups', () => {
  let admin: TestPanelUser;
  let student: { id: string };
  beforeEach(async () => {
    await resetDatabase();
    admin = await makePanelUser('CENTRE', { name: 'Follow Admin' });
    student = await makeAccount({ verified: false });
  });
  const url = (id = student.id) => `/manage/applicants/${id}/follow-ups`;

  it('are not added once the student is finally approved; the earlier ones stay', async () => {
    const centre = await makeCentre();
    const batch = await makeBatch({ centre, by: admin });
    const s = await makeApplication('DIVISION', { centre, by: admin, batch });
    expect((await post(url(s.student.id), admin.token, { status: 'CALLED' })).status).toBe(201);
    await setStage(s.student.id, 'APPROVED');
    const refused = await post(url(s.student.id), admin.token, { status: 'SECOND_CALL' });
    expect([refused.status, refused.body.message]).toEqual([409, FINAL_NO_FOLLOW_UP]);
    expect((await get(url(s.student.id), admin.token)).body.data.map((f: { status: string }) => f.status)).toEqual(['CALLED']);
  });

  it('are kept, newest first, and the newest is the current one', async () => {
    const first = await post(url(), admin.token, { status: 'CALLED', note: '  Did not pick up; call again tomorrow  ' });
    expect(first.status).toBe(201);
    expect(first.body.message).toBe('Follow-up saved');
    expect(first.body.data).toEqual([
      {
        status: 'CALLED',
        status_label: 'Follow-up call',
        note: 'Did not pick up; call again tomorrow',
        at: expect.any(String),
        by: 'Follow Admin',
      },
    ]);
    const second = await post(url(), admin.token, { status: 'SECOND_CALL' });
    expect(second.body.data.map((f: { status: string; note: string | null }) => [f.status, f.note])).toEqual([
      ['SECOND_CALL', null],
      ['CALLED', 'Did not pick up; call again tomorrow'],
    ]);
    expect((await get(url(), admin.token)).body.data).toEqual(second.body.data);
    expect((await list(admin.token)).body.data[0].follow_up).toEqual(second.body.data[0]);
    /* Recorded without the note. */
    const [event] = await audits('edp.follow_up.create');
    expect(event).toMatchObject({
      resource: 'student_account',
      resource_id: student.id,
      actor_id: admin.id,
      details: { status: 'CALLED', hasNote: true },
    });
    expect(JSON.stringify(event)).not.toContain('pick up');
  });

  it('check the status and the note', async () => {
    expect(detailsOf(await post(url(), admin.token, { status: '', note: 'x'.repeat(1001) }))).toEqual([
      { field: 'body.status', message: 'Choose a follow-up status' },
      { field: 'body.note', message: 'Note must be at most 1000 characters' },
    ]);
    for (const body of [{}, { status: 7 }, { status: 'x'.repeat(21) }, { status: 'MAYBE' }, { status: 'pending' }])
      expect([body, detailsOf(await post(url(), admin.token, body))]).toEqual([
        body,
        [{ field: 'body.status', message: 'Choose a follow-up status' }],
      ]);
    expect(await audits('edp.follow_up.create')).toEqual([]);
    expect(detailsOf(await post(url(), admin.token, { status: 'CALLED', note: 'a\u0000b' }))).toEqual([
      { field: 'body.note', message: 'Note contains characters that cannot be saved' },
    ]);
    expect(detailsOf(await post(url(), admin.token, { status: 'CALLED', by: 'me' }))).toEqual([
      { field: 'body.by', message: 'Unknown field' },
    ]);
    const lines = await post(url(), admin.token, { status: 'CALLED', note: 'line one\nline two' });
    expect(lines.body.data[0].note).toBe('line one\nline two');
    const blank = await post(url(), admin.token, { status: 'PENDING', note: '   ' });
    expect(blank.body.data[0]).toMatchObject({ status: 'PENDING', note: null });
    expect((await post(url(), admin.token, { status: 'FORM_FILLED', note: 'x'.repeat(1000) })).status).toBe(201);
  });

  it('answer 404 for an unknown, malformed or deleted student', async () => {
    await pool.query(`UPDATE student_accounts SET deleted_at = now() WHERE id = $1`, [student.id]);
    for (const id of [UNKNOWN_ID, 'abc', student.id]) {
      for (const res of [await get(url(id), admin.token), await post(url(id), admin.token, { status: 'PENDING' })]) {
        expect([id, res.status, res.body.message]).toEqual([id, 404, 'Student not found']);
      }
    }
    expect(await audits('edp.follow_up.create')).toEqual([]);
  });

  it('stay when the one who recorded them is gone', async () => {
    const gone = await makePanelUser('CENTRE');
    await post(url(), gone.token, { status: 'FORM_FILLED', note: 'Done' });
    await pool.query(`UPDATE panel_users SET deleted_at = now(), is_active = false WHERE id = $1`, [gone.id]);
    expect((await get(url(), admin.token)).body.data).toEqual([
      expect.objectContaining({ status: 'FORM_FILLED', note: 'Done', by: gone.name }),
    ]);
  });
});

describe('follow-up statuses: the list "Follow-up status" of Masters → Dropdown lists', () => {
  let admin: TestPanelUser;
  let viewer: TestPanelUser;
  let student: { id: string };
  beforeEach(async () => {
    await resetDatabase();
    admin = await makePanelUser('CENTRE');
    viewer = await makePanelUser('VIEWER');
    student = await makeAccount();
  });
  const MASTER = '/manage/masters/FOLLOW_UP_STATUS';
  const codes = async () => ((await get('/manage/follow-up-statuses', viewer.token)).body.data as { code: string }[]).map((s) => s.code);
  const entry = async (code: string) =>
    ((await get(`${MASTER}?limit=100`, admin.token)).body.data as { id: string; code: string; in_use: boolean }[]).find(
      (o) => o.code === code,
    )!;
  const record = (status: string) => post(`/manage/applicants/${student.id}/follow-ups`, admin.token, { status });
  const history = async () => (await get(`/manage/applicants/${student.id}/follow-ups`, admin.token)).body.data;
  const filterCodes = async () =>
    ((await get('/manage/filters', viewer.token)).body.data.follow_ups as { code: string }[]).map((s) => s.code);
  const followUpCounts = async () => (await get('/manage/summary', viewer.token)).body.data.follow_ups;

  it('are the four of the program at first, in order; a list of the panel, never offered to students', async () => {
    const res = await get('/manage/follow-up-statuses', viewer.token);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([
      { code: 'PENDING', label: 'Pending follow-up' },
      { code: 'CALLED', label: 'Follow-up call' },
      { code: 'SECOND_CALL', label: 'Second follow-up' },
      { code: 'FORM_FILLED', label: 'Form filled' },
    ]);
    expect((await get('/manage/follow-up-statuses')).status).toBe(401);
    const lists = (await get('/manage/masters', viewer.token)).body.data as { kind: string }[];
    expect(lists.find((k) => k.kind === 'FOLLOW_UP_STATUS')).toEqual({
      kind: 'FOLLOW_UP_STATUS',
      name: 'Follow-up status',
      count: 4,
      active: 4,
      can_add: true,
      can_delete: true,
      stored_as: 'code',
    });
    expect((await entry('PENDING')).in_use).toBe(false);
    expect((await loadProgram()).kinds()).not.toContain('FOLLOW_UP_STATUS');
  });

  it('one added to the list gets a code of its own (never given again) and can be recorded, filtered and counted', async () => {
    const added = await post(MASTER, admin.token, { name_en: 'Not reachable', order: 25 });
    expect(added.status).toBe(201);
    expect(added.body.data).toMatchObject({ code: 'FU1', value: 'FU1', name_en: 'Not reachable', order: 25, is_active: true, in_use: false });
    expect(await codes()).toEqual(['PENDING', 'CALLED', 'FU1', 'SECOND_CALL', 'FORM_FILLED']);
    const saved = await record('FU1');
    expect(saved.status).toBe(201);
    expect(saved.body.data[0]).toMatchObject({ status: 'FU1', status_label: 'Not reachable' });
    expect((await entry('FU1')).in_use).toBe(true);
    const listed = await get('/manage/applicants?follow_up=FU1', viewer.token);
    expect((listed.body.data as Row[]).map((r) => [r.id, (r.follow_up as { status_label: string }).status_label])).toEqual([
      [student.id, 'Not reachable'],
    ]);
    expect(await filterCodes()).toEqual(['PENDING', 'CALLED', 'FU1', 'SECOND_CALL', 'FORM_FILLED']);
    expect(await followUpCounts()).toEqual({ NONE: 0, PENDING: 0, CALLED: 0, FU1: 1, SECOND_CALL: 0, FORM_FILLED: 0 });
    /* A deleted code is never given again. */
    const second = (await post(MASTER, admin.token, { name_en: 'Call back later' })).body.data;
    expect(second.code).toBe('FU2');
    expect((await request('delete', `${MASTER}/${second.id}`, admin.token)).status).toBe(200);
    expect((await post(MASTER, admin.token, { name_en: 'Wrong number' })).body.data.code).toBe('FU3');
    /* Only an admin changes the list. */
    expect((await post(MASTER, viewer.token, { name_en: 'Busy' })).status).toBe(403);
  });

  it('a new name shows everywhere; switched off or deleted it is no longer offered, and kept where it was recorded', async () => {
    await record('CALLED');
    const called = await entry('CALLED');
    expect(called.in_use).toBe(true);
    expect((await patch(`${MASTER}/${called.id}`, admin.token, { name_en: 'First call done' })).status).toBe(200);
    expect((await history())[0]).toMatchObject({ status: 'CALLED', status_label: 'First call done' });
    expect(((await get('/manage/applicants', viewer.token)).body.data[0] as Row).follow_up).toMatchObject({
      status: 'CALLED',
      status_label: 'First call done',
    });
    expect((await get('/manage/follow-up-statuses', viewer.token)).body.data[1]).toEqual({ code: 'CALLED', label: 'First call done' });

    /* Switched off: not offered, not accepted; still a choice of the filter and counted. */
    await patch(`${MASTER}/${called.id}`, admin.token, { is_active: false });
    expect(await codes()).toEqual(['PENDING', 'SECOND_CALL', 'FORM_FILLED']);
    expect(detailsOf(await record('CALLED'))).toEqual([{ field: 'body.status', message: 'Choose a follow-up status' }]);
    expect(await filterCodes()).toContain('CALLED');
    expect(await ids(viewer.token, '?follow_up=CALLED')).toEqual([student.id]);

    /* Deleted: not a choice of the filter any more; the follow-up still shows its name, and the student is still counted. */
    expect((await request('delete', `${MASTER}/${called.id}`, admin.token)).status).toBe(200);
    expect(await filterCodes()).toEqual(['PENDING', 'SECOND_CALL', 'FORM_FILLED']);
    expect((await history())[0]).toMatchObject({ status: 'CALLED', status_label: 'First call done' });
    expect(await followUpCounts()).toEqual({ NONE: 0, PENDING: 0, CALLED: 1, SECOND_CALL: 0, FORM_FILLED: 0 });

    /* With none switched on, nothing can be recorded. */
    await pool.query(`UPDATE program_options SET is_active = false WHERE kind = 'FOLLOW_UP_STATUS'`);
    expect(await codes()).toEqual([]);
    expect(detailsOf(await record('PENDING'))).toEqual([{ field: 'body.status', message: 'Choose a follow-up status' }]);
  });
});

describe('sorting the list', () => {
  let viewer: TestPanelUser;
  const made: Record<string, string> = {};
  beforeAll(async () => {
    await resetDatabase();
    viewer = await makePanelUser('VIEWER');
    /* Created on these days; two of the same name. */
    for (const [key, first, last, day] of [
      ['chetan', 'chetan', 'Kale', '2026-01-01'],
      ['asha', 'Asha', 'Patil', '2026-02-01'],
      ['bhavesh', 'Bhavesh', 'More', '2026-03-01'],
      ['asha2', 'Asha', 'Patil', '2026-04-01'],
    ]) {
      made[key] = (await makeAccount({ first_name: first, last_name: last })).id;
      await pool.query(`UPDATE student_accounts SET created_at = $2 WHERE id = $1`, [made[key], `${day}T06:00:00Z`]);
    }
  });
  const order = async (query: string) => {
    const res = await list(viewer.token, query);
    expect([query, res.status]).toEqual([query, 200]);
    const byId = Object.fromEntries(Object.entries(made).map(([k, v]) => [v, k]));
    return (res.body.data as Row[]).map((r) => byId[r.id]);
  };

  it('by name A–Z or Z–A (capitals or not; the same names newest first), or by the day the account was created', async () => {
    expect(await order('?sortBy=name&sortOrder=asc')).toEqual(['asha2', 'asha', 'bhavesh', 'chetan']);
    expect(await order('?sortBy=name&sortOrder=desc')).toEqual(['chetan', 'bhavesh', 'asha2', 'asha']);
    expect(await order('?sortBy=createdAt&sortOrder=asc')).toEqual(['chetan', 'asha', 'bhavesh', 'asha2']);
    expect(await order('?sortBy=createdAt&sortOrder=desc')).toEqual(['asha2', 'bhavesh', 'asha', 'chetan']);
    /* Newest first unless asked. */
    expect(await order('')).toEqual(['asha2', 'bhavesh', 'asha', 'chetan']);
    expect(await order('?sortBy=name')).toEqual(['chetan', 'bhavesh', 'asha2', 'asha']);
  });

  it('sorts before paging and with the filters', async () => {
    expect(await order('?sortBy=name&sortOrder=asc&limit=2&page=2')).toEqual(['bhavesh', 'chetan']);
    expect(await order('?sortBy=name&sortOrder=asc&search=asha')).toEqual(['asha2', 'asha']);
    expect(await order('?sortBy=createdAt&sortOrder=asc&created_from=2026-02-01')).toEqual(['asha', 'bhavesh', 'asha2']);
    expect(fieldsOf(await list(viewer.token, '?sortBy=mobile&sortOrder=up'))).toEqual(['query.sortBy', 'query.sortOrder']);
  });
});
