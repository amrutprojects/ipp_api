import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { one, pool, rows, transaction } from '../../src/db/pool';
import { env } from '../../src/config/env';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { districtId, makeApplication, makeBatch, makeCentre, makePanelUser, type TestPanelUser } from '../helpers/factory';
import { BUSY, withoutDateRules } from '../../src/modules/officer/approval-dates.service';
import { get, post, put } from '../panel/helpers';

/*
 * Approval date edit (docs/APPROVAL_DATE_EDIT.md): the Super Admin changes the real date and time a batch was approved at an
 * officer level. Fixtures are built with explicit approval_events and audit_logs at known IST times, so the exact rows that
 * change (and the exact instants) can be checked. Tests run only on ipp_backend_test.
 */

const BASE = '/manage/officer/approval-dates';
const setFlag = (on: boolean) => {
  (env as { APPROVAL_DATE_EDIT: boolean }).APPROVAL_DATE_EDIT = on;
};
beforeAll(() => setFlag(true));
afterAll(() => {
  setFlag(false);
  return closeDatabase();
});

/* The officer approval chain at known IST wall-clock times (India has no DST, so UTC+05:30 is exact). */
const T = {
  auditor: '2026-12-10T09:00',
  sent: '2026-12-10T10:00',
  division: '2026-12-11T11:00',
  coep: '2026-12-12T12:00',
  headOffice: '2026-12-13T13:00',
};
const inst = (local: string) => new Date(`${local}:00+05:30`);
const ms = (v: Date | string) => new Date(v).getTime();

let admin: TestPanelUser;
let centre: string;
let batch: string;

async function addEvent(appId: string, from: string, to: string, at: Date) {
  await pool.query(
    `INSERT INTO approval_events (application_id, action, from_stage, to_stage, actor_kind, panel_user_id, actor_name, created_at)
     VALUES ($1, 'APPROVE', $2, $3, 'PANEL', $4, $5, $6)`,
    [appId, from, to, admin.id, admin.name, at],
  );
}
async function batchAudit(batchId: string, at: Date, appIds: string[]) {
  await pool.query(
    `INSERT INTO audit_logs (action, resource, resource_id, actor_kind, actor_id, details, created_at)
     VALUES ('officer.batch.approve', 'batch', $1, 'PANEL', $2, $3, $4)`,
    [batchId, admin.id, JSON.stringify({ approved: appIds.length, applicationIds: appIds }), at],
  );
}
/* A student of `into`, fully approved through Head Office at the given times. */
async function approvedApp(into: string, times = T): Promise<string> {
  const { applicationId: id } = await makeApplication('VERIFIED_DOCS', { centre, by: admin });
  await pool.query(
    `UPDATE applications SET batch_id = $2, approval_stage = 'APPROVED', stage_updated_at = $3, approved_at = $3, approved_by = $4 WHERE id = $1`,
    [id, into, inst(times.headOffice), admin.id],
  );
  await addEvent(id, 'AUDITOR', 'BATCH', inst(times.auditor));
  await addEvent(id, 'BATCH', 'DIVISION', inst(times.sent));
  await addEvent(id, 'DIVISION', 'COEP', inst(times.division));
  await addEvent(id, 'COEP', 'HEAD_OFFICE', inst(times.coep));
  await addEvent(id, 'HEAD_OFFICE', 'APPROVED', inst(times.headOffice));
  return id;
}
/* Two fully-approved students, with one batch-approve audit row at each officer level. */
async function fullBatch(): Promise<string[]> {
  const a = await approvedApp(batch);
  const b = await approvedApp(batch);
  const appIds = [a, b];
  await batchAudit(batch, inst(T.division), appIds);
  await batchAudit(batch, inst(T.coep), appIds);
  await batchAudit(batch, inst(T.headOffice), appIds);
  return appIds;
}

/* A comparable picture of every row the feature may touch, for the batch. */
async function snapshot(): Promise<string> {
  const ev = await rows(
    `SELECT e.seq::text, e.from_stage, e.created_at FROM approval_events e JOIN applications p ON p.id = e.application_id
     WHERE p.batch_id = $1 ORDER BY e.seq`,
    [batch],
  );
  const ap = await rows(`SELECT id, stage_updated_at FROM applications WHERE batch_id = $1 ORDER BY id`, [batch]);
  const au = await rows(`SELECT id, action, resource, resource_id, created_at FROM audit_logs ORDER BY id`);
  return JSON.stringify({ ev, ap, au });
}
const auditCount = async () => (await one<{ n: number }>(`SELECT count(*)::int AS n FROM audit_logs`))!.n;

beforeEach(async () => {
  await resetDatabase();
  setFlag(true);
  admin = await makePanelUser('ADMIN', { name: 'Super' });
  centre = await makeCentre();
  batch = await makeBatch({ centre, by: admin, size: 10 });
});

describe('access and the switch', () => {
  it('lists the editable levels for the Super Admin', async () => {
    const res = await get(`${BASE}/levels`, admin.token);
    expect(res.status).toBe(200);
    expect(res.body.data.levels.map((l: { level: string }) => l.level)).toEqual(['DIVISION', 'COEP', 'HEAD_OFFICE']);
  });

  it('is the Super Admin’s only (an officer gets 403)', async () => {
    const coep = await makePanelUser({ permissions: ['officer.view', 'officer.coep'] });
    const res = await post(`${BASE}/preview`, coep.token, { batchId: batch, level: 'COEP', at: '2026-12-12T18:00' });
    expect(res.status).toBe(403);
  });

  it('is unavailable (404) while the switch is off', async () => {
    await fullBatch();
    setFlag(false);
    expect((await get(`${BASE}/levels`, admin.token)).status).toBe(404);
    expect((await post(`${BASE}/preview`, admin.token, { batchId: batch, level: 'COEP', at: '2026-12-12T18:00' })).status).toBe(
      404,
    );
    expect((await post(`${BASE}/apply`, admin.token, { batchId: batch, level: 'COEP', at: '2026-12-12T18:00' })).status).toBe(
      404,
    );
  });
});

describe('preview', () => {
  it('lists the rows that would change and changes nothing', async () => {
    await fullBatch();
    const before = await snapshot();
    const res = await post(`${BASE}/preview`, admin.token, { batchId: batch, level: 'COEP', at: '2026-12-12T18:00' });
    expect(res.status).toBe(200);
    const p = res.body.data;
    expect(p.canApply).toBe(true);
    expect(p.students).toBe(2);
    expect(p.approvalEvents).toHaveLength(2);
    expect(p.approvalEvents[0]).toMatchObject({ from: 'COEP', to: 'Head Office' });
    expect(ms(p.approvalEvents[0].newAt)).toBe(ms(inst('2026-12-12T18:00')));
    /* COEP is not the student's latest transition (Head Office is), so stage_updated_at is not synced. */
    expect(p.stageUpdated).toHaveLength(0);
    /* Only the COEP batch-approve audit row (at the old COEP time) is matched. */
    expect(p.auditLogs).toHaveLength(1);
    expect(ms(p.auditLogs[0].oldAt)).toBe(ms(inst(T.coep)));
    expect(await snapshot()).toBe(before);
  });

  it('gives a printable PDF of the preview', async () => {
    await fullBatch();
    const res = await post(`${BASE}/preview.pdf`, admin.token, { batchId: batch, level: 'COEP', at: '2026-12-12T18:00' }).buffer(
      true,
    );
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
  });

  it('a batch that does not exist is 404', async () => {
    const res = await post(`${BASE}/preview`, admin.token, {
      batchId: '7b1f2c3e-1111-4222-8333-444455556666',
      level: 'COEP',
      at: '2026-12-12T18:00',
    });
    expect(res.status).toBe(404);
  });
});

describe('apply', () => {
  it('changes exactly the three places and writes no audit row', async () => {
    await fullBatch();
    const audits = await auditCount();
    const at = '2026-12-14T10:00';
    const want = ms(inst(at));
    const res = await post(`${BASE}/apply`, admin.token, { batchId: batch, level: 'HEAD_OFFICE', at });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ approvalEvents: 2, stageUpdated: 2, auditLogs: 1, auditLogsLeft: 0 });

    const ho = await rows<{ created_at: Date }>(
      `SELECT e.created_at FROM approval_events e JOIN applications p ON p.id = e.application_id WHERE p.batch_id = $1 AND e.from_stage = 'HEAD_OFFICE'`,
      [batch],
    );
    expect(ho.every((r) => ms(r.created_at) === want)).toBe(true);
    const ap = await rows<{ stage_updated_at: Date }>(`SELECT stage_updated_at FROM applications WHERE batch_id = $1`, [batch]);
    expect(ap.every((r) => ms(r.stage_updated_at) === want)).toBe(true);
    /* updated_at is exactly the date of the stage. */
    const apart = await one<{ n: number }>(
      `SELECT count(*)::int AS n FROM applications WHERE batch_id = $1 AND updated_at IS DISTINCT FROM stage_updated_at`,
      [batch],
    );
    expect(apart!.n).toBe(0);
    /* The earlier levels' events are untouched. */
    const coep = await rows<{ created_at: Date }>(
      `SELECT e.created_at FROM approval_events e JOIN applications p ON p.id = e.application_id WHERE p.batch_id = $1 AND e.from_stage = 'COEP'`,
      [batch],
    );
    expect(coep.every((r) => ms(r.created_at) === ms(inst(T.coep)))).toBe(true);
    /* The Head Office audit row shifted; the earlier audit rows did not; no new row. */
    const times = await rows<{ created_at: Date }>(`SELECT created_at FROM audit_logs ORDER BY created_at`);
    expect(times.map((r) => ms(r.created_at))).toEqual([ms(inst(T.division)), ms(inst(T.coep)), want]);
    expect(await auditCount()).toBe(audits);
  });

  it('keeps the tables append-only: an ordinary change is still refused', async () => {
    await fullBatch();
    await expect(pool.query(`UPDATE approval_events SET reason = 'x' WHERE from_stage = 'COEP'`)).rejects.toThrow(/append-only/);
    await expect(pool.query(`DELETE FROM approval_events WHERE from_stage = 'COEP'`)).rejects.toThrow(/append-only/);
    /* Even a created_at change is refused, also with the flag of the removed migration 0030. */
    await expect(pool.query(`UPDATE approval_events SET created_at = now() WHERE from_stage = 'COEP'`)).rejects.toThrow(
      /append-only/,
    );
    for (const table of ['approval_events', 'audit_logs'])
      await expect(
        transaction(async (db) => {
          await db.query(`SET LOCAL app.allow_created_at_edit = 'on'`);
          await db.query(`UPDATE ${table} SET created_at = now()`);
        }),
      ).rejects.toThrow(/append-only/);
    await expect(pool.query(`UPDATE audit_logs SET action = 'x' WHERE action = 'officer.batch.approve'`)).rejects.toThrow(
      /append-only/,
    );
    await expect(pool.query(`DELETE FROM audit_logs WHERE action = 'officer.batch.approve'`)).rejects.toThrow(/append-only/);
  });

  it('undo (old and new swapped) restores the originals exactly', async () => {
    await fullBatch();
    const before = await snapshot();
    expect((await post(`${BASE}/apply`, admin.token, { batchId: batch, level: 'COEP', at: '2026-12-12T18:00' })).status).toBe(
      200,
    );
    expect(await snapshot()).not.toBe(before);
    expect((await post(`${BASE}/apply`, admin.token, { batchId: batch, level: 'COEP', at: '2026-12-12T12:00' })).status).toBe(
      200,
    );
    expect(await snapshot()).toBe(before);
  });
});

/* The code switches three triggers off for the change (docs/APPROVAL_DATE_EDIT.md): they must be on again whatever happens. */
describe('the rules of the database', () => {
  const body = { level: 'HEAD_OFFICE', at: '2026-12-14T10:00' };
  const rulesAreOn = async () => {
    const found = await rows<{ rule: string }>(
      `SELECT tgrelid::regclass || ' ' || tgfoid::regproc || ' ' || tgenabled::text AS rule FROM pg_trigger
        WHERE tgname IN ('applications_updated_at', 'approval_events_append_only', 'audit_logs_append_only') ORDER BY 1`,
    );
    expect(found.map((r) => r.rule)).toEqual([
      'applications set_updated_at O',
      'approval_events refuse_change_but_clear O',
      'audit_logs refuse_change O',
    ]);
    await expect(pool.query(`UPDATE audit_logs SET created_at = now()`)).rejects.toThrow(/append-only/);
    await expect(pool.query(`DELETE FROM approval_events`)).rejects.toThrow(/append-only/);
  };

  it('are on again after a change, after a refusal and after an error half-way', async () => {
    await fullBatch();
    await rulesAreOn();
    expect((await post(`${BASE}/apply`, admin.token, { batchId: batch, ...body })).status).toBe(200);
    await rulesAreOn();
    expect((await post(`${BASE}/apply`, admin.token, { batchId: batch, ...body, at: '2027-06-01T10:00' })).status).toBe(409);
    await rulesAreOn();
    const before = await snapshot();
    const broken = transaction((db) =>
      withoutDateRules(db, async () => {
        await db.query(`UPDATE audit_logs SET created_at = now()`);
        throw new Error('half-way');
      }),
    );
    await expect(broken).rejects.toThrow('half-way');
    expect(await snapshot()).toBe(before);
    await rulesAreOn();
  });

  /* Someone else's change of another batch's form, not finished yet. */
  const otherSaving = async () => {
    const [mine] = await fullBatch();
    const theirs = await approvedApp(await makeBatch({ centre, by: admin, size: 10 }));
    const db = await pool.connect();
    await db.query('BEGIN');
    await db.query(`UPDATE applications SET student_active_at = now() WHERE id = $1`, [theirs]);
    return { db, mine: mine! };
  };

  it('a change waits for others who are saving, and never makes them fail', async () => {
    const { db, mine } = await otherSaving();
    try {
      const applying = post(`${BASE}/apply`, admin.token, { batchId: batch, ...body }).then((r) => r);
      await new Promise((resolve) => setTimeout(resolve, 500));
      /* They go on to a form of this batch, then to the other two tables: a deadlock if the change waited with its locks held. */
      await db.query(`UPDATE applications SET student_active_at = now() WHERE id = $1`, [mine]);
      await db.query(
        `INSERT INTO approval_events (application_id, action, from_stage, to_stage, actor_kind, panel_user_id, actor_name, created_at)
                      SELECT $1, 'APPROVE', 'AUDITOR', 'BATCH', 'PANEL', $2, 'X', now() WHERE false`,
        [mine, admin.id],
      );
      await db.query(`INSERT INTO audit_logs (action, resource, actor_kind) VALUES ('test.other', 'test', 'PANEL')`);
      await db.query('COMMIT');
      expect((await applying).body.data).toMatchObject({ approvalEvents: 2, stageUpdated: 2, auditLogs: 1 });
    } finally {
      /* Nothing to undo unless a step failed. */
      await db.query('ROLLBACK');
      db.release();
    }
    await rulesAreOn();
  });

  it('gives up with a message, and changes nothing, when they do not finish', async () => {
    const { db } = await otherSaving();
    try {
      const before = await snapshot();
      const res = await post(`${BASE}/apply`, admin.token, { batchId: batch, ...body });
      expect(res.status).toBe(409);
      expect(res.body.message).toBe(BUSY);
      expect(await snapshot()).toBe(before);
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
    await rulesAreOn();
  });
});

describe('the checks that refuse the change', () => {
  it('refuses a time in the future', async () => {
    await fullBatch();
    const body = { batchId: batch, level: 'COEP', at: '2027-06-01T10:00' };
    const p = (await post(`${BASE}/preview`, admin.token, body)).body.data;
    expect(p.canApply).toBe(false);
    expect(p.blockers.some((b: { reason: string }) => /future/i.test(b.reason))).toBe(true);
    const res = await post(`${BASE}/apply`, admin.token, body);
    expect(res.status).toBe(409);
    expect(res.body.error.students.some((s: { reason: string }) => /future/i.test(s.reason))).toBe(true);
  });

  it('refuses a time that would break a student’s history order', async () => {
    await fullBatch();
    const early = await post(`${BASE}/apply`, admin.token, { batchId: batch, level: 'COEP', at: '2026-12-10T08:00' });
    expect(early.status).toBe(409);
    expect(early.body.error.students.some((s: { reason: string }) => /earlier step/i.test(s.reason))).toBe(true);
    const late = await post(`${BASE}/apply`, admin.token, { batchId: batch, level: 'COEP', at: '2026-12-20T10:00' });
    expect(late.status).toBe(409);
    expect(late.body.error.students.some((s: { reason: string }) => /next step/i.test(s.reason))).toBe(true);
  });

  it('refuses a Head Office time after the batch has started', async () => {
    await fullBatch();
    await pool.query(`UPDATE batches SET started_at = $2 WHERE id = $1`, [batch, inst('2026-12-14T00:00')]);
    const res = await post(`${BASE}/apply`, admin.token, { batchId: batch, level: 'HEAD_OFFICE', at: '2026-12-15T10:00' });
    expect(res.status).toBe(409);
    expect(res.body.error.students.some((s: { reason: string }) => /start/i.test(s.reason))).toBe(true);
  });

  it('refuses when the level is not fully approved', async () => {
    await fullBatch();
    /* A third student with the Divisional Officer's approval but none from COEP. */
    const c = await makeApplication('VERIFIED_DOCS', { centre, by: admin });
    await pool.query(`UPDATE applications SET batch_id = $2, approval_stage = 'COEP', stage_updated_at = $3 WHERE id = $1`, [
      c.applicationId,
      batch,
      inst(T.division),
    ]);
    await addEvent(c.applicationId, 'AUDITOR', 'BATCH', inst(T.auditor));
    await addEvent(c.applicationId, 'BATCH', 'DIVISION', inst(T.sent));
    await addEvent(c.applicationId, 'DIVISION', 'COEP', inst(T.division));
    const body = { batchId: batch, level: 'COEP', at: '2026-12-12T18:00' };
    const p = (await post(`${BASE}/preview`, admin.token, body)).body.data;
    expect(p.canApply).toBe(false);
    expect(p.blockers.some((b: { reason: string }) => /not approved by coep/i.test(b.reason))).toBe(true);
    expect((await post(`${BASE}/apply`, admin.token, body)).status).toBe(409);
  });
});

describe('a shared approve_many row', () => {
  it('is left untouched and listed on its own', async () => {
    const appIds = await fullBatch();
    /* Another batch with a student, and an approve_many that covers this batch and that one, at the old COEP time. */
    const batch2 = await makeBatch({ centre, by: admin, size: 10 });
    const other = await approvedApp(batch2);
    const code2 = (await one<{ code: string }>(`SELECT code FROM batches WHERE id = $1`, [batch2]))!.code;
    await pool.query(
      `INSERT INTO audit_logs (action, resource, resource_id, actor_kind, actor_id, details, created_at)
       VALUES ('officer.application.approve_many', 'application', NULL, 'PANEL', $1, $2, $3)`,
      [admin.id, JSON.stringify({ approved: 3, skipped: 0, applicationIds: [...appIds, other] }), inst(T.coep)],
    );

    const body = { batchId: batch, level: 'COEP', at: '2026-12-12T18:00' };
    const p = (await post(`${BASE}/preview`, admin.token, body)).body.data;
    expect(p.auditLogs.map((a: { action: string }) => a.action)).toEqual(['officer.batch.approve']);
    expect(p.auditLogsShared).toHaveLength(1);
    expect(p.auditLogsShared[0]).toMatchObject({ action: 'officer.application.approve_many', otherBatches: [code2] });

    const res = await post(`${BASE}/apply`, admin.token, body);
    expect(res.body.data).toMatchObject({ auditLogs: 1, auditLogsLeft: 1 });
    /* The shared row still sits at the old COEP time. */
    const shared = await one<{ created_at: Date }>(
      `SELECT created_at FROM audit_logs WHERE action = 'officer.application.approve_many'`,
    );
    expect(ms(shared!.created_at)).toBe(ms(inst(T.coep)));
  });
});

/*
 * Approvals made by the officers through the API, not fixtures: their times have microseconds, and each approval and its audit
 * row are written together. They are then put back some days (microseconds kept), so there is room to change them.
 */
describe('real approvals', () => {
  const DAY = 86_400_000;
  /* A whole minute in IST, some days ago. */
  const ago = (days: number, hm = '10:00') =>
    new Date(Date.now() - days * DAY + 330 * 60_000).toISOString().slice(0, 10) + `T${hm}`;
  const LEVELS = ['DIVISION', 'COEP', 'HEAD_OFFICE'] as const;
  let officers: Record<(typeof LEVELS)[number], TestPanelUser>;

  beforeEach(async () => {
    officers = {
      DIVISION: await makePanelUser({ permissions: ['officer.view', 'officer.division'] }),
      COEP: await makePanelUser({ permissions: ['officer.view', 'officer.coep'] }),
      HEAD_OFFICE: await makePanelUser({ permissions: ['officer.view', 'officer.head_office'] }),
    };
    await pool.query(`INSERT INTO panel_user_districts (user_id, district_id) VALUES ($1, $2)`, [
      officers.DIVISION.id,
      await districtId(),
    ]);
  });

  const back = (days: number) =>
    transaction((db) =>
      withoutDateRules(db, async () => {
        await db.query(`UPDATE approval_events SET created_at = created_at - $1 * interval '1 day'`, [days]);
        await db.query(`UPDATE applications SET stage_updated_at = stage_updated_at - $1 * interval '1 day'`, [days]);
        await db.query(`UPDATE audit_logs SET created_at = created_at - $1 * interval '1 day' WHERE action LIKE 'officer.%'`, [
          days,
        ]);
      }),
    );
  const students = async (into: string, n: number) => {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) ids.push((await makeApplication('DIVISION', { centre, by: admin, batch: into })).applicationId);
    return ids;
  };
  /* Approved by the Divisional Officer 5 days ago, COEP 4 and the Head Office 3. */
  const approvedByAll = async (by = officers) => {
    await students(batch, 2);
    for (const level of LEVELS) {
      await back(1);
      expect((await post(`/manage/officer/batches/${batch}/approve`, by[level].token, {})).status).toBe(200);
    }
    await back(3);
  };
  const auditRows = () =>
    rows<{ id: number; created_at: Date; micros: number }>(
      `SELECT id, created_at, (extract(microseconds FROM created_at)::int % 1000) AS micros FROM audit_logs WHERE action LIKE 'officer.%' ORDER BY id`,
    );

  it('moves the audit row with the approval, though its time has microseconds', async () => {
    await approvedByAll();
    /* All at whole milliseconds by chance would prove nothing (one in a thousand million). */
    expect((await auditRows()).some((a) => a.micros > 0)).toBe(true);
    const [division, coep, headOffice] = await auditRows();
    const at = ago(2);
    const p = (await post(`${BASE}/preview`, admin.token, { batchId: batch, level: 'HEAD_OFFICE', at })).body.data;
    expect(p.auditLogs.map((a: { id: number }) => a.id)).toEqual([headOffice!.id]);
    expect(p.auditLogsMissing).toEqual([]);

    const res = await post(`${BASE}/apply`, admin.token, { batchId: batch, level: 'HEAD_OFFICE', at });
    expect(res.body.data).toMatchObject({
      approvalEvents: 2,
      stageUpdated: 2,
      auditLogs: 1,
      auditLogsLeft: 0,
      auditLogsMissing: 0,
    });
    const after = await auditRows();
    expect(ms(after[2]!.created_at)).toBe(ms(inst(at)));
    expect(after.slice(0, 2)).toEqual([division, coep]);
  });

  it('students approved one by one: each audit row moves', async () => {
    const ids = await students(batch, 2);
    await back(1);
    for (const id of ids) await post(`/manage/officer/applications/${id}/approve`, officers.DIVISION.token, {});
    await back(2);
    const at = ago(1);
    const res = await post(`${BASE}/apply`, admin.token, { batchId: batch, level: 'DIVISION', at });
    expect(res.body.data).toMatchObject({ approvalEvents: 2, auditLogs: 2, auditLogsMissing: 0 });
    expect((await auditRows()).every((a) => ms(a.created_at) === ms(inst(at)))).toBe(true);
  });

  it('an approve_many over two batches is found, listed and left alone', async () => {
    const batch2 = await makeBatch({ centre, by: admin, size: 10 });
    const ids = [...(await students(batch, 1)), ...(await students(batch2, 1))];
    await back(1);
    expect((await post('/manage/officer/approve', officers.DIVISION.token, { ids })).body.data.approved).toBe(2);
    await back(2);
    const before = await auditRows();
    const res = await post(`${BASE}/apply`, admin.token, { batchId: batch, level: 'DIVISION', at: ago(1) });
    expect(res.body.data).toMatchObject({ approvalEvents: 1, auditLogs: 0, auditLogsLeft: 1, auditLogsMissing: 0 });
    expect(await auditRows()).toEqual(before);
  });

  it.each([
    ['an officer each', false],
    ['one user who decides at every level', true],
  ])('two levels at the same minute (%s): only the chosen level’s audit row moves', async (_name, same) => {
    const one = same ? await makePanelUser({ permissions: ['officer.view', 'officer.coep', 'officer.head_office'] }) : null;
    await approvedByAll(one ? { ...officers, COEP: one, HEAD_OFFICE: one } : officers);
    const [, coep, headOffice] = await auditRows();
    for (const level of ['HEAD_OFFICE', 'COEP'])
      expect((await post(`${BASE}/apply`, admin.token, { batchId: batch, level, at: ago(2) })).body.data.auditLogs).toBe(1);

    const moved = await post(`${BASE}/apply`, admin.token, { batchId: batch, level: 'HEAD_OFFICE', at: ago(1) });
    expect(moved.body.data).toMatchObject({ approvalEvents: 2, auditLogs: 1 });
    const time = new Map((await auditRows()).map((a) => [a.id, ms(a.created_at)]));
    expect(time.get(headOffice!.id)).toBe(ms(inst(ago(1))));
    expect(time.get(coep!.id)).toBe(ms(inst(ago(2))));
  });

  it('Head Office off: the final approval is COEP’s, and cannot be after the batch started', async () => {
    expect((await put('/manage/officer/chain', admin.token, { headOffice: false })).status).toBe(200);
    await students(batch, 1);
    for (const level of ['DIVISION', 'COEP'] as const) {
      await back(1);
      expect((await post(`/manage/officer/batches/${batch}/approve`, officers[level].token, {})).status).toBe(200);
    }
    await back(4);
    await pool.query(`UPDATE batches SET started_at = $2 WHERE id = $1`, [batch, inst(ago(2))]);
    const late = await post(`${BASE}/apply`, admin.token, { batchId: batch, level: 'COEP', at: ago(1) });
    expect(late.status).toBe(409);
    expect(late.body.error.students[0].reason).toMatch(/cannot start before it is finally approved/);
    expect((await post(`${BASE}/apply`, admin.token, { batchId: batch, level: 'COEP', at: ago(3) })).status).toBe(200);
  });

  it('an officer’s approval at the same moment keeps its own date', async () => {
    const [id] = await students(batch, 1);
    for (const level of ['DIVISION', 'COEP'] as const) {
      await back(1);
      expect((await post(`/manage/officer/batches/${batch}/approve`, officers[level].token, {})).status).toBe(200);
    }
    await back(3);
    /* The Head Office's approval, not finished yet: it has locked the form, as every decision does first. */
    const officer = await pool.connect();
    try {
      await officer.query('BEGIN');
      await officer.query(`SELECT 1 FROM applications WHERE id = $1 FOR UPDATE`, [id]);
      const applying = post(`${BASE}/apply`, admin.token, { batchId: batch, level: 'COEP', at: ago(1) }).then((r) => r);
      /* The change waits for the officer's lock. */
      await vi.waitFor(
        async () =>
          expect((await one<{ n: number }>(`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`))!.n).toBeGreaterThan(0),
        10_000,
      );
      await officer.query(
        `INSERT INTO approval_events (application_id, action, from_stage, to_stage, actor_kind, panel_user_id, actor_name)
         VALUES ($1, 'APPROVE', 'HEAD_OFFICE', 'APPROVED', 'PANEL', $2, 'HO')`,
        [id, officers.HEAD_OFFICE.id],
      );
      await officer.query(`UPDATE applications SET approval_stage = 'APPROVED', stage_updated_at = now() WHERE id = $1`, [id]);
      await officer.query('COMMIT');
      const res = await applying;
      expect(res.body.data).toMatchObject({ approvalEvents: 1, stageUpdated: 0, auditLogs: 1 });
    } finally {
      officer.release();
    }
    const same = await one<{ same: boolean }>(
      `SELECT p.stage_updated_at = (SELECT created_at FROM approval_events e WHERE e.application_id = p.id ORDER BY seq DESC LIMIT 1) AS same
         FROM applications p WHERE p.id = $1`,
      [id],
    );
    expect(same!.same).toBe(true);
  });

  it('names the students whose approval has no audit row at its time', async () => {
    await approvedByAll();
    /* The audit log left behind, as the first version of this tool did. */
    await transaction((db) =>
      withoutDateRules(db, () =>
        db.query(`UPDATE approval_events SET created_at = $1 WHERE from_stage = 'HEAD_OFFICE'`, [inst(ago(2))]),
      ),
    );
    const p = (await post(`${BASE}/preview`, admin.token, { batchId: batch, level: 'HEAD_OFFICE', at: ago(1) })).body.data;
    expect(p.canApply).toBe(true);
    expect(p.auditLogs).toEqual([]);
    expect(p.auditLogsMissing).toHaveLength(2);
  });
});

describe('the date and time', () => {
  it.each([
    '2026-02-31T10:00',
    '2026-04-31T10:00',
    '2025-02-29T10:00',
    '0000-01-01T10:00',
    '2026-12-12T24:00',
    '2026-12-12T10:00:75',
    'yesterday',
    '',
  ])('refuses "%s" with a message, not a server error', async (at) => {
    for (const what of ['preview', 'apply', 'preview.pdf']) {
      const res = await post(`${BASE}/${what}`, admin.token, { batchId: batch, level: 'COEP', at });
      expect(res.status).toBe(422);
    }
  });
});
