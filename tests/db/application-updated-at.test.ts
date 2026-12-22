import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { one, pool } from '../../src/db/pool';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { districtId, makeApplication, makeBatch, makeCentre, makePanelUser, type TestPanelUser } from '../helpers/factory';
import { post } from '../panel/helpers';

/* applications.updated_at is the date of the stage whenever that date changes, and now() at any other change (0031). */
let admin: TestPanelUser;
let officer: TestPanelUser;
let batch: string;
let id: string;
let other: string;

beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('ADMIN');
  const centre = await makeCentre();
  batch = await makeBatch({ centre, by: admin });
  officer = await makePanelUser({ permissions: ['officer.view', 'officer.division'] });
  await pool.query(`INSERT INTO panel_user_districts (user_id, district_id) VALUES ($1, $2)`, [officer.id, await districtId()]);
  id = (await makeApplication('DIVISION', { centre, by: admin, batch })).applicationId;
  other = (await makeApplication('DIVISION', { centre, by: admin, batch })).applicationId;
});
afterAll(closeDatabase);

/* Compared in the database: it keeps microseconds, a JS date does not. */
const row = async (of = id) =>
  (await one<{ same: boolean; stage: string | null; updated: string; age: number }>(
    `SELECT updated_at = stage_updated_at AS same, stage_updated_at::text AS stage, updated_at::text AS updated,
            extract(epoch FROM clock_timestamp() - updated_at)::float AS age FROM applications WHERE id = $1`,
    [of],
  ))!;
const PAST = '2026-12-01 10:00:00.123456+05:30';
const setStageDate = (at: string | null) => pool.query(`UPDATE applications SET stage_updated_at = $2 WHERE id = $1`, [id, at]);

describe('applications.updated_at', () => {
  it('is exactly the date of the stage when that date is changed, on that row only', async () => {
    const untouched = await row(other);
    await setStageDate(PAST);
    expect(await row()).toMatchObject({ same: true });
    expect((await one<{ ok: boolean }>(`SELECT updated_at = $2::timestamptz AS ok FROM applications WHERE id = $1`, [id, PAST]))!.ok).toBe(true);
    expect((await row(other)).updated).toBe(untouched.updated);
  });

  it('cannot be set to another date in the same change', async () => {
    await pool.query(`UPDATE applications SET stage_updated_at = $2, updated_at = now() WHERE id = $1`, [id, PAST]);
    expect((await row()).same).toBe(true);
  });

  it('is now at any other change: another column, the same stage date again, or the stage date taken away', async () => {
    await setStageDate(PAST);
    const { stage } = await row();
    await pool.query(`UPDATE applications SET student_active_at = now() WHERE id = $1`, [id]);
    expect(await row()).toMatchObject({ same: false, stage });
    expect((await row()).age).toBeLessThan(60);
    await setStageDate('2026-12-02 10:00+05:30');
    await setStageDate('2026-12-02 10:00+05:30');
    expect((await row()).age).toBeLessThan(60);
    await setStageDate(PAST);
    await setStageDate(null);
    expect((await row()).age).toBeLessThan(60);
  });

  it.each(['approve', 'reject'])('an officer’s %s now gives both the same time', async (action) => {
    await setStageDate(PAST);
    const res = await post(`/manage/officer/applications/${id}/${action}`, officer.token, action === 'reject' ? { reason: 'The photo is not readable' } : {});
    expect(res.status).toBe(200);
    const after = await row();
    expect(after.same).toBe(true);
    expect(after.age).toBeLessThan(60);
  });
});
