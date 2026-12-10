import { describe, expect, it } from 'vitest';
import data from '../../src/db/seeds/fresh-data.json';
import { FRESH_USERS } from '../../src/db/seeds/fresh';
import { isPermission } from '../../src/program/permissions';

/* The fresh start (npm run db:fresh) fills a database from fresh-data.json: what it holds must fit together. */
type Row = Record<string, unknown>;
const d = data as unknown as Record<string, Row[]>;
const ids = (table: string) => new Set(d[table]!.map((r) => r.id));

describe('fresh seed data', () => {
  it('every role permission is one the panel knows, and there is one Super Admin role', () => {
    expect(d.role_permissions!.filter((p) => !isPermission(String(p.permission)))).toEqual([]);
    expect(d.roles!.filter((r) => r.is_super)).toHaveLength(1);
    const roles = ids('roles');
    expect(d.role_permissions!.every((p) => roles.has(p.role_id))).toBe(true);
  });

  it("the Centre Auditor makes its own centre's batches and completes them (Add candidates)", () => {
    const role = d.roles!.find((r) => r.name === 'Centre Auditor')!;
    const perms = d.role_permissions!.filter((p) => p.role_id === role.id).map((p) => p.permission);
    expect(perms).toEqual(expect.arrayContaining(['batches.view', 'batches.create', 'batches.edit', 'batches.size', 'students.create']));
    /* The batch size of its centre, and none of the centre's other settings. */
    expect(perms).not.toContain('settings.edit');
    expect(FRESH_USERS.find((u) => u.role === 'Centre Auditor')).toMatchObject({ centres: ['SMG-01'] });
  });

  it('each login is made for a role, centre and district the data has', () => {
    const roles = new Set(d.roles!.map((r) => r.name));
    const centres = new Set(d.centres!.map((c) => c.code));
    const districts = new Set(d.districts!.map((x) => x.name));
    for (const u of FRESH_USERS) {
      expect(roles.has(u.role)).toBe(true);
      for (const c of 'centres' in u ? u.centres : []) expect(centres.has(c)).toBe(true);
      for (const x of 'districts' in u ? u.districts : []) expect(districts.has(x)).toBe(true);
    }
    expect(new Set(FRESH_USERS.map((u) => u.role)).size).toBe(d.roles!.length);
  });

  it('references point at rows the data has', () => {
    const options = ids('program_options');
    const centres = ids('centres');
    expect(d.centre_technologies!.every((t) => centres.has(t.centre_id) && options.has(t.option_id))).toBe(true);
    expect(d.centre_settings!.every((s) => centres.has(s.centre_id))).toBe(true);
    const districts = ids('districts');
    expect(d.centres!.every((c) => districts.has(c.district_id))).toBe(true);
    expect(d.districts!.every((x) => ids('states').has(x.state_id))).toBe(true);
  });

  it('holds no personal data and no local test rows', () => {
    const text = JSON.stringify(data);
    expect(text).not.toMatch(/local test|@example\.invalid|password/i);
    expect(d.centres!.every((c) => c.contact_person === null && c.email === null && c.contact_number === null)).toBe(true);
  });
});
