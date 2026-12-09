import { describe, expect, it } from 'vitest';
import { pool } from '../../src/db/pool';
import { makeCentre, makePanelUser, request } from '../helpers/factory';
import { accountRow, application, details, newEmail, setUp, signUp, verify } from './helpers';

/* Sign-up names the centre the student registers at: it becomes the student's centre (centre-wise data, settings, technologies). */
setUp();

describe('POST /auth/register: the centre', () => {
  it('is required, and must be an active centre that is not deleted', async () => {
    expect(details(await signUp(newEmail(), { centre_id: undefined }))).toEqual([
      { field: 'body.centre_id', message: 'Centre is required' },
    ]);
    expect(details(await signUp(newEmail(), { centre_id: 'not-a-centre' }))).toEqual([
      { field: 'body.centre_id', message: 'Centre is not valid' },
    ]);
    expect(details(await signUp(newEmail(), { centre_id: 5 }))).toEqual([
      { field: 'body.centre_id', message: 'Centre must be text' },
    ]);
    const closed = await makeCentre({ active: false });
    const deleted = await makeCentre();
    await pool.query(`UPDATE centres SET is_active = false, deleted_at = now() WHERE id = $1`, [deleted]);
    for (const centre_id of ['7b1f2c3e-1111-4222-8333-444455556666', closed, deleted]) {
      const email = newEmail();
      const res = await signUp(email, { centre_id });
      expect(res.status).toBe(422);
      expect(details(res)).toEqual([{ field: 'body.centre_id', message: 'Select a valid centre' }]);
      /* Nothing is stored. */
      expect((await pool.query(`SELECT 1 FROM student_accounts WHERE email = $1`, [email])).rowCount).toBe(0);
    }
  });

  it('is stored with the account, shown in it, and fills in the Center Name of the draft form', async () => {
    const centre = await makeCentre({ name: 'Satara Centre', district: 'SAT' });
    const email = newEmail();
    expect((await signUp(email, { centre_id: centre.toUpperCase() })).status).toBe(201);
    expect((await accountRow(email)).centre_id).toBe(centre);
    const verified = await verify(email);
    expect(verified.status).toBe(200);
    expect(verified.body.data.account.centre_id).toBe(centre);
    const token = verified.body.data.token as string;
    expect((await request('get', '/me', token)).body.data.centre_id).toBe(centre);
    expect((await application(token)).body.data.form.centre_id).toBe(centre);
  });

  it('is replaced when an unverified sign-up is made again', async () => {
    const [first, second] = [await makeCentre(), await makeCentre()];
    const email = newEmail();
    expect((await signUp(email, { centre_id: first })).status).toBe(201);
    expect((await signUp(email, { centre_id: second })).status).toBe(201);
    expect((await accountRow(email)).centre_id).toBe(second);
  });

  it("makes the student one of the centre's: its panel users see them, another centre's do not", async () => {
    const [mine, theirs] = [await makeCentre(), await makeCentre()];
    const email = newEmail();
    await signUp(email, { centre_id: mine });
    const id = (await accountRow(email)).id as string;
    const local = await makePanelUser({ permissions: ['students.view'] }, { centres: [mine] });
    const other = await makePanelUser({ permissions: ['students.view'] }, { centres: [theirs] });
    expect((await request('get', `/manage/applicants/${id}`, local.token)).status).toBe(200);
    expect((await request('get', `/manage/applicants/${id}`, other.token)).status).toBe(404);
    const listed = async (token: string) =>
      ((await request('get', '/manage/applicants', token)).body.data as { id: string }[]).map((s) => s.id);
    expect(await listed(local.token)).toContain(id);
    expect(await listed(other.token)).not.toContain(id);
  });
});
