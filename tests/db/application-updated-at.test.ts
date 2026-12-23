import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { one, pool } from '../../src/db/pool';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { districtId, makeApplication, makeBatch, makeCentre, makePanelUser, type TestPanelUser } from '../helpers/factory';
import { post } from '../panel/helpers';

/* applications.updated_at is now() at every change (0001, back in 0032); only the approval date edit gives it another date. */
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
  it('is now at every change, the date of the stage too, on that row only', async () => {
    const untouched = await row(other);
    for (const change of [
      `stage_updated_at = '${PAST}'`,
      `stage_updated_at = '${PAST}', updated_at = '${PAST}'`,
      'student_active_at = now()',
    ]) {
      await pool.query(`UPDATE applications SET ${change} WHERE id = $1`, [id]);
      const now = await row();
      expect(now.same).toBe(false);
      expect(now.age).toBeLessThan(60);
    }
    expect((await row(other)).updated).toBe(untouched.updated);
  });

  it.each(['approve', 'reject'])('an officer’s %s now gives both the same time', async (action) => {
    await setStageDate(PAST);
    const res = await post(
      `/manage/officer/applications/${id}/${action}`,
      officer.token,
      action === 'reject' ? { reason: 'The photo is not readable' } : {},
    );
    expect(res.status).toBe(200);
    const after = await row();
    expect(after.same).toBe(true);
    expect(after.age).toBeLessThan(60);
  });
});
