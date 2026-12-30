import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { one, pool, rows } from '../../src/db/pool';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { today } from '../../src/lib/dates';
import { NOT_BY_SUPER_RUN } from '../../src/modules/panel/batches.service';
import { makeApplication, makeBatch, makeCentre, makePanelUser, PASSWORD, type TestPanelUser } from '../helpers/factory';
import { audits, detailsOf, fieldsOf, get, post, setStage } from './helpers';

/* Starting and ending a batch (POST /manage/batches/:id/start and /end), confirmed with the e-mail and password. */
let admin: TestPanelUser;
let viewer: TestPanelUser;
let centre: string;
let batchId: string;
let pending: string;
beforeEach(async () => {
  await resetDatabase();
  /* A centre's Auditor: the Super Admin does not start or end a batch. */
  admin = await makePanelUser('CENTRE', { name: 'Program Auditor' });
  viewer = await makePanelUser('VIEWER');
  centre = await makeCentre({ name: 'Nashik Center', code: 'NC-1' });
  /* Complete (2 of its saved size 2): it starts once both are final approved. */
  batchId = await makeBatch({ centre, by: admin, size: 2 });
  await makeApplication('APPROVED', { centre, by: admin, batch: batchId });
  pending = (await makeApplication('DIVISION', { centre, by: admin, batch: batchId })).student.id;
});
afterAll(closeDatabase);

const justNow = () => new Date().toISOString();
/* A day so many days after another (YYYY-MM-DD). */
const plus = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
/* 2027-03-14 → 14/03/2027. */
const dmy = (day: string) => day.split('-').reverse().join('/');
/* The start: the From and To dates (From today, where the program is run). The end: the day it ended (default today). */
const confirm = (over: object = {}, who: TestPanelUser = admin) => ({ email: who.email, password: PASSWORD, end_date: today(), ...over });
const dates = (over: object = {}, who: TestPanelUser = admin) => ({
  email: who.email,
  password: PASSWORD,
  start_date: today(),
  end_date: plus(today(), 90),
  ...over,
});
const start = (body: object = dates(), token = admin.token) => post(`/manage/batches/${batchId}/start`, token, body);
const end = (body: object = confirm(), token = admin.token) => post(`/manage/batches/${batchId}/end`, token, body);
const runOf = async () => (await get(`/manage/batches/${batchId}`, admin.token)).body.data;
const messages = () =>
  rows<{ kind: string }>(`SELECT kind FROM link_outbox WHERE batch_id = $1 AND kind = 'BATCH_UPDATE' ORDER BY seq`, [batchId]);

describe('starting and ending a batch', () => {
  it('starts once every student is final approved, now, with its From and To dates, and ends after it', async () => {
    let b = await runOf();
    expect(b.run).toEqual({
      status: 'NOT_STARTED',
      execution: 'NOT_STARTED',
      ready: false,
      ready_reason: 'A batch starts once every student of it is final approved: 1 of 2 are now.',
      started_at: null,
      started_by: null,
      ended_at: null,
      ended_by: null,
      ends_from: null,
    });
    expect(b.runs).toEqual([]);
    /* One student is still with the Divisional Officer. */
    let res = await start();
    expect([res.status, res.body.message]).toEqual([409, 'A batch starts once every student of it is final approved: 1 of 2 are now.']);

    await setStage(pending, 'APPROVED');
    expect((await runOf()).run).toMatchObject({ status: 'NOT_STARTED', ready: true });
    await pool.query(`UPDATE batches SET start_date = '2026-01-05', end_date = '2026-04-05' WHERE id = $1`, [batchId]);
    /* From a day ahead: a future start date is fine. */
    const [from, to] = [plus(today(), 2), plus(today(), 92)];
    const before = Date.now();
    res = await start(dates({ start_date: from, end_date: to }));
    expect(res.status).toBe(200);
    expect(res.body.data.run).toMatchObject({ status: 'ONGOING', started_by: 'Program Auditor', ended_at: null });
    /* Started now; the dates given are the batch's. */
    const startedAt = new Date(res.body.data.run.started_at).toISOString();
    expect(Date.parse(startedAt)).toBeGreaterThanOrEqual(before - 1000);
    expect(Date.parse(startedAt)).toBeLessThanOrEqual(Date.now() + 1000);
    expect(res.body.data).toMatchObject({ start_date: from, end_date: to });
    expect((await audits('edp.batch.start')).map((a) => a.details)).toEqual([
      { at: startedAt, start_date: from, end_date: to, before: { start_date: '2026-01-05', end_date: '2026-04-05' } },
    ]);
    /* Only once. */
    expect((await start()).status).toBe(409);
    /* The list shows it too. */
    const listed = (await get('/manage/batches', admin.token)).body.data.find((x: { id: string }) => x.id === batchId);
    expect(listed.run.status).toBe('ONGOING');

    /* Not ended early: only from its end date. */
    expect(res.body.data.run.ends_from).toBe(to);
    res = await end(confirm());
    expect([res.status, res.body.message]).toEqual([409, `This batch can be ended from ${dmy(to)}, its end date: a batch is not ended early.`]);

    /* Its end date reached (the batch ran 30 days and was to end 2 days ago): the Auditor ends it on a later day. */
    const [ranFrom, planned] = [plus(today(), -30), plus(today(), -2)];
    await pool.query(`UPDATE batches SET start_date = $2, end_date = $3 WHERE id = $1`, [batchId, ranFrom, planned]);
    expect((await runOf()).run.ends_from).toBe(planned);
    res = await end(confirm({ end_date: plus(planned, -1) }));
    expect([res.status, detailsOf(res)]).toEqual([
      422,
      [{ field: 'body.end_date', message: `The end date cannot be before ${dmy(planned)}, the end date set when the batch started.` }],
    ]);
    res = await end(confirm({ end_date: plus(today(), 1) }));
    expect(detailsOf(res)).toEqual([{ field: 'body.end_date', message: 'The end date cannot be after today.' }]);
    /* A day, not a time. */
    expect(fieldsOf(await end(confirm({ end_date: `${today()}T10:00` })))).toEqual(['body.end_date']);
    expect(fieldsOf(await end(confirm({ end_date: undefined, at: justNow() })))).toEqual(['body.at', 'body.end_date']);

    const ended = plus(today(), -1);
    const beforeEnd = Date.now();
    res = await end(confirm({ end_date: ended }));
    expect(res.status).toBe(200);
    expect(res.body.data.run).toMatchObject({ status: 'ENDED', ended_by: 'Program Auditor', ends_from: null });
    /* The day given is the batch's end date; the end is recorded now. */
    expect(res.body.data).toMatchObject({ start_date: ranFrom, end_date: ended });
    const endedAt = new Date(res.body.data.run.ended_at).toISOString();
    expect(Date.parse(endedAt)).toBeGreaterThanOrEqual(beforeEnd - 1000);
    expect(Date.parse(endedAt)).toBeLessThanOrEqual(Date.now() + 1000);
    expect((await end()).status).toBe(409);

    /* The history keeps both, oldest first, each with the batch's dates as they were set then. */
    b = await runOf();
    expect(
      b.runs.map((r: { action: string; by: string; at: string; start_date: string; end_date: string }) => [
        r.action,
        r.by,
        new Date(r.at).toISOString(),
        r.start_date,
        r.end_date,
      ]),
    ).toEqual([
      ['START', 'Program Auditor', startedAt, from, to],
      ['END', 'Program Auditor', endedAt, ranFrom, ended],
    ]);
    /* Each is audited; nothing is queued for Sarthi. */
    expect(await messages()).toEqual([]);
    expect((await audits('edp.batch.start')).map((a) => a.resource_id)).toEqual([batchId]);
    expect((await audits('edp.batch.end')).map((a) => [a.resource_id, a.details])).toEqual([
      [batchId, { at: endedAt, end_date: ended, before: { end_date: planned } }],
    ]);
  });

  it('a batch started without an end date ends after its start date, up to today', async () => {
    await setStage(pending, 'APPROVED');
    expect((await start()).status).toBe(200);
    const ranFrom = plus(today(), -10);
    await pool.query(`UPDATE batches SET start_date = $2, end_date = NULL WHERE id = $1`, [batchId, ranFrom]);
    expect((await runOf()).run.ends_from).toBe(plus(ranFrom, 1));
    const res = await end(confirm({ end_date: ranFrom }));
    expect(detailsOf(res)).toEqual([{ field: 'body.end_date', message: `The end date must be after the start date (${dmy(ranFrom)}).` }]);
    expect((await end(confirm({ end_date: plus(ranFrom, 1) }))).body.data).toMatchObject({ end_date: plus(ranFrom, 1) });
  });

  it('asks the e-mail and password of the signed-in user, and keeps them signed in when they are wrong', async () => {
    await setStage(pending, 'APPROVED');
    const other = await makePanelUser('ADMIN');
    for (const body of [dates({ password: 'wrong-password' }), dates({ email: other.email })]) {
      const res = await start(body);
      expect(res.status).toBe(422);
      expect(detailsOf(res)).toEqual([
        { field: 'body.password', message: 'The email or password is not right. Enter the ones you are signed in with.' },
      ]);
    }
    expect((await runOf()).run.status).toBe('NOT_STARTED');
    /* The e-mail in any case. */
    expect((await start(dates({ email: admin.email.toUpperCase() }))).status).toBe(200);
  });

  it('refuses a To date not after the From date, a time, missing fields, and a viewer', async () => {
    await setStage(pending, 'APPROVED');
    let res = await start(dates({ end_date: today() }));
    expect([res.status, detailsOf(res)]).toEqual([422, [{ field: 'body.end_date', message: 'End date must be after the start date' }]]);
    /* Also when both are past. */
    for (const days of [-20, -21]) {
      res = await start(dates({ start_date: plus(today(), -20), end_date: plus(today(), days) }));
      expect([res.status, detailsOf(res)]).toEqual([422, [{ field: 'body.end_date', message: 'End date must be after the start date' }]]);
    }
    res = await start(dates({ start_date: '2026-02-30', end_date: 'soon' }));
    expect(detailsOf(res)).toEqual([
      { field: 'body.start_date', message: 'Enter a valid start date' },
      { field: 'body.end_date', message: 'Enter a valid end date' },
    ]);
    /* Days, not a time; the end's time is not taken for the start. */
    res = await start(dates({ start_date: `${today()}T10:00` }));
    expect(fieldsOf(res)).toEqual(['body.start_date']);
    res = await start(dates({ at: justNow() }));
    expect(res.status).toBe(422);
    res = await start({ email: admin.email });
    expect(res.status).toBe(422);
    expect(fieldsOf(res)).toEqual(['body.end_date', 'body.password', 'body.start_date']);
    expect((await start(dates({}, viewer), viewer.token)).status).toBe(403);
    expect((await end()).status).toBe(409);
    expect((await runOf()).runs).toEqual([]);
  });

  it.each([
    ['a past From date', -30, 60, 'ONGOING'],
    ['a past From date and today as the To date', -30, 0, 'END_DUE'],
    ['both dates past', -400, -310, 'END_DUE'],
    ['both dates ahead', 200, 290, 'SCHEDULED'],
  ])('starts with any dates: %s', async (_, fromDays, toDays, execution) => {
    await setStage(pending, 'APPROVED');
    const [from, to] = [plus(today(), fromDays), plus(today(), toDays)];
    const res = await start(dates({ start_date: from, end_date: to }));
    expect(res.status).toBe(200);
    /* Started now, whatever its dates; they are the batch's, and the history keeps them. */
    expect(res.body.data).toMatchObject({ start_date: from, end_date: to, run: { status: 'ONGOING', execution, ends_from: to } });
    expect(Math.abs(Date.parse(res.body.data.run.started_at) - Date.now())).toBeLessThan(60_000);
    expect((await runOf()).runs).toMatchObject([{ action: 'START', start_date: from, end_date: to }]);
    /* The list finds it by that status and by its start date. */
    const listed = async (query: string) =>
      ((await get(`/manage/batches?${query}`, admin.token)).body.data as { id: string }[]).map((x) => x.id);
    expect(await listed(`status=${execution}`)).toEqual([batchId]);
    expect(await listed(`start_from=${from}&start_to=${from}`)).toEqual([batchId]);
    expect(await listed(`start_from=${plus(from, 1)}`)).toEqual([]);
    /* Its end date reached: it may be ended at once, with that end date. Else not yet. */
    const ended = await end(confirm({ end_date: to }));
    expect(ended.status).toBe(execution === 'END_DUE' ? 200 : 409);
    if (execution === 'END_DUE') expect(ended.body.data).toMatchObject({ start_date: from, end_date: to, run: { status: 'ENDED' } });
  });

  it('shows its execution status from its dates, and the list filters by the same rule', async () => {
    const listed = async (status: string) =>
      ((await get(`/manage/batches?status=${status}`, admin.token)).body.data as { id: string }[]).map((x) => x.id);
    const is = async (execution: string) => {
      expect((await runOf()).run.execution).toBe(execution);
      expect(await listed(execution)).toEqual([batchId]);
      for (const other of ['NOT_STARTED', 'READY', 'SCHEDULED', 'ONGOING', 'END_DUE', 'ENDED'].filter((s) => s !== execution))
        expect(await listed(other)).toEqual([]);
    };
    /* Batch Created, then Ready to Start once every student is final approved. */
    await is('NOT_STARTED');
    await setStage(pending, 'APPROVED');
    await is('READY');
    /* Started with a start date still to come: Scheduled. */
    expect((await start(dates({ start_date: plus(today(), 2), end_date: plus(today(), 30) }))).status).toBe(200);
    await is('SCHEDULED');
    /* From its start date to the day before its end date: Ongoing. */
    await pool.query(`UPDATE batches SET start_date = $2, end_date = $3 WHERE id = $1`, [batchId, today(), plus(today(), 1)]);
    await is('ONGOING');
    /* Its end date reached, not ended: End Date Reached; also past it. */
    await pool.query(`UPDATE batches SET start_date = $2, end_date = $3 WHERE id = $1`, [batchId, plus(today(), -10), today()]);
    await is('END_DUE');
    await pool.query(`UPDATE batches SET end_date = $2 WHERE id = $1`, [batchId, plus(today(), -3)]);
    await is('END_DUE');
    /* Started without an end date (before the start asked for one): from the day after its start date. */
    await pool.query(`UPDATE batches SET start_date = $2, end_date = NULL WHERE id = $1`, [batchId, today()]);
    await is('ONGOING');
    await pool.query(`UPDATE batches SET start_date = $2 WHERE id = $1`, [batchId, plus(today(), -1)]);
    await is('END_DUE');
    /* Ended by the Auditor: Batch Ended. */
    await pool.query(`UPDATE batches SET start_date = $2, end_date = $3 WHERE id = $1`, [batchId, plus(today(), -10), plus(today(), -1)]);
    expect((await end()).status).toBe(200);
    await is('ENDED');
  });

  it('is never started or ended by the Super Admin (403), whatever their permissions', async () => {
    await setStage(pending, 'APPROVED');
    const superAdmin = await makePanelUser('ADMIN', { name: 'Super Admin' });
    let res = await start(dates({}, superAdmin), superAdmin.token);
    expect([res.status, res.body.message]).toEqual([403, NOT_BY_SUPER_RUN]);
    expect((await runOf()).run.status).toBe('NOT_STARTED');
    /* The Auditor starts it; the Super Admin cannot end it either. */
    expect((await start()).status).toBe(200);
    await pool.query(`UPDATE batches SET start_date = $2, end_date = $3 WHERE id = $1`, [batchId, plus(today(), -30), plus(today(), -1)]);
    res = await end(confirm({}, superAdmin), superAdmin.token);
    expect([res.status, res.body.message]).toEqual([403, NOT_BY_SUPER_RUN]);
    expect((await runOf()).run.status).toBe('ONGOING');
    expect((await one<{ n: number }>(`SELECT count(*)::int AS n FROM batch_runs WHERE batch_id = $1`, [batchId]))!.n).toBe(1);
    expect((await end()).status).toBe(200);
  });

  it('keeps the history as it was written', async () => {
    await setStage(pending, 'APPROVED');
    await start();
    await expect(pool.query(`UPDATE batch_runs SET actor_name = 'Someone else'`)).rejects.toThrow(/append-only/);
    expect((await one<{ n: number }>(`SELECT count(*)::int AS n FROM batch_runs`))!.n).toBe(1);
  });
});
