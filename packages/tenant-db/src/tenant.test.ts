import { describe, expect, it } from 'vitest';
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { createPool, isUuid, withTenant } from './index.js';

describe('tenant-db guards', () => {
  it('validates uuids', () => {
    expect(isUuid('0193a1b2-0000-7000-8000-000000000001')).toBe(true);
    expect(isUuid("x' or '1'='1")).toBe(false);
  });

  it('refuses non-uuid tenant ids before touching the database', async () => {
    const db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool: new pg.Pool() }) });
    await expect(withTenant(db, 'not-a-uuid', () => Promise.resolve(1))).rejects.toThrow(/UUID/);
    await db.destroy();
  });

  it('requires a bounded pool size', () => {
    expect(() =>
      createPool({ connectionString: 'postgres://x@localhost/x', max: 0, applicationName: 't' }),
    ).toThrow();
    expect(() =>
      createPool({ connectionString: 'postgres://x@localhost/x', max: 1000, applicationName: 't' }),
    ).toThrow();
  });
});
