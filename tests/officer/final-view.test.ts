import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../../src/db/pool';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { districtId, makeApplication, makeBatch, makeCentre, makePanelUser, type TestPanelUser } from '../helpers/factory';
import { get, post, put } from '../panel/helpers';

/*
 * "Final approved candidates: View" (program/final-view.ts): a centre's login without it sees a final approved student as still
 * with the last officer, everywhere; one with it sees the final approval.
 */
let admin: TestPanelUser;
let centre: string;
let batch: string;
let officers: TestPanelUser[];
let seer: TestPanelUser;
let blind: TestPanelUser;

const CENTRE_VIEW = ['dashboard.view', 'students.view', 'students.export', 'batches.view'] as const;
const BASE = '/manage/officer';

beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('ADMIN', { name: 'Super' });
  centre = await makeCentre();
  batch = await makeBatch({ centre, by: admin });
  officers = [
    await makePanelUser({ permissions: ['officer.view', 'officer.division'] }, { name: 'DO One' }),
    await makePanelUser({ permissions: ['officer.view', 'officer.coep'] }, { name: 'COEP One' }),
    await makePanelUser({ permissions: ['officer.view', 'officer.head_office'] }, { name: 'HO One' }),
  ];
  await pool.query(`INSERT INTO panel_user_districts (user_id, district_id) VALUES ($1, $2)`, [
    officers[0]!.id,
    await districtId(),
  ]);
  seer = await makePanelUser({ permissions: [...CENTRE_VIEW, 'final_approved.view'] }, { name: 'Sees', centres: [centre] });
  blind = await makePanelUser({ permissions: [...CENTRE_VIEW] }, { name: 'Does not see', centres: [centre] });
});
afterAll(closeDatabase);

/* A student of the batch, approved by every officer on (the Super Admin last while Head Office is off). */
async function finalApproved(headOffice = true) {
  const { applicationId, student } = await makeApplication('DIVISION', { centre, by: admin, batch });
  const deciders = headOffice ? officers : [officers[0]!, officers[1]!];
  for (const o of deciders) expect((await post(`${BASE}/applications/${applicationId}/approve`, o.token, {})).status).toBe(200);
  return student.id;
}

/* What one login sees of it, on every screen. */
async function seen(user: TestPanelUser, account: string) {
  const [list, finalList, summary, filters, dashboard, detail, b, bell] = await Promise.all([
    get('/manage/applicants', user.token),
    get('/manage/applicants?application_stage=APPROVED', user.token),
    get('/manage/summary', user.token),
    get('/manage/filters', user.token),
    get('/manage/dashboard', user.token),
    get(`/manage/applicants/${account}`, user.token),
    get(`/manage/batches/${batch}`, user.token),
    get('/manage/notifications', user.token),
  ]);
  const row = list.body.data[0];
  const member = b.body.data.members[0];
  return {
    listStage: row.approval.stage,
    listFinal: row.final_verified,
    listRegisterId: !!row.approval.register_id,
    finalFilter: finalList.body.meta.total,
    summary: {
      final: summary.body.data.approvals.APPROVED,
      head: summary.body.data.approvals.HEAD_OFFICE,
      admin: summary.body.data.approvals.ADMIN,
    },
    finalStageOffered: filters.body.data.stages.some((s: { code: string }) => s.code === 'APPROVED'),
    dashboardFinal: dashboard.body.data.final,
    detailStage: detail.body.data.approval.stage,
    historyFinal: detail.body.data.history.some((e: { to: { stage: string } }) => e.to.stage === 'APPROVED'),
    batchFinal: b.body.data.stages.APPROVED,
    memberStage: member.approval.stage,
    memberRegisterId: !!member.register_id,
    bell: bell.status,
  };
}

describe('Final approved candidates: View', () => {
  it('with it, a centre’s login sees the final approval on every screen and in its bell', async () => {
    const account = await finalApproved();
    expect(await seen(seer, account)).toEqual({
      listStage: 'APPROVED',
      listFinal: true,
      listRegisterId: true,
      finalFilter: 1,
      summary: { final: 1, head: 0, admin: 0 },
      finalStageOffered: true,
      dashboardFinal: { VERIFIED: 1, NOT_VERIFIED: 0 },
      detailStage: 'APPROVED',
      historyFinal: true,
      batchFinal: 1,
      memberStage: 'APPROVED',
      memberRegisterId: true,
      bell: 200,
    });
  });

  it('without it, the student shows as still with Head Office: no final stage, filter, count, history step or bell', async () => {
    const account = await finalApproved();
    expect(await seen(blind, account)).toEqual({
      listStage: 'HEAD_OFFICE',
      listFinal: false,
      listRegisterId: false,
      finalFilter: 0,
      summary: { final: 0, head: 1, admin: 0 },
      finalStageOffered: false,
      dashboardFinal: null,
      detailStage: 'HEAD_OFFICE',
      historyFinal: false,
      batchFinal: 0,
      memberStage: 'HEAD_OFFICE',
      memberRegisterId: false,
      bell: 403,
    });
    /* Its filter "With Head Office" finds it. */
    expect((await get('/manage/applicants?application_stage=HEAD_OFFICE', blind.token)).body.meta.total).toBe(1);
  });

  it('without it, while Head Office approval is off, the student shows as still with the COEP (the last level on)', async () => {
    await put(`${BASE}/chain`, admin.token, { headOffice: false });
    const account = await finalApproved(false);
    const s = await seen(blind, account);
    expect([s.listStage, s.detailStage, s.memberStage, s.summary]).toEqual([
      'COEP',
      'COEP',
      'COEP',
      { final: 0, head: 0, admin: 0 },
    ]);
    expect((await get('/manage/summary', blind.token)).body.data.approvals.COEP).toBe(1);
  });

  it('the catalogue offers it, and migration 0022 gives it to every role there is but the Super Admin’s', async () => {
    const modules = (await get('/manage/permissions', admin.token)).body.data;
    expect(JSON.stringify(modules)).toContain('final_approved');
    await pool.query(`DELETE FROM role_permissions WHERE permission = 'final_approved.view'`);
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { projectRoot } = await import('../../src/config/env');
    await pool.query(fs.readFileSync(path.join(projectRoot, 'src/db/migrations/0022_final_approved_view.sql'), 'utf8'));
    const { rows } = await pool.query<{ is_super: boolean; has: boolean }>(
      `SELECT r.is_super, EXISTS (SELECT 1 FROM role_permissions p WHERE p.role_id = r.id AND p.permission = 'final_approved.view') AS has
       FROM roles r WHERE r.deleted_at IS NULL`,
    );
    expect(rows.length).toBeGreaterThan(2);
    for (const r of rows) expect(r.has).toBe(!r.is_super);
  });
});
