import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '@suntek/db-migrate';
import { withTenant } from '@suntek/tenant-db';
import { MIGRATIONS_DIR, processOnce, upsertBranchRef, type BranchRef } from '../../src/index.js';
import { createTestDatabase, type TestDatabase } from '../../src/testing.js';

let t: TestDatabase;

beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(async () => {
  await t.drop();
});

describe('__short___db from scratch', () => {
  it('is idempotent: a second run applies nothing', async () => {
    const again = await migrate(t.url('__short___owner'), MIGRATIONS_DIR);
    expect(again.applied).toEqual([]);
    expect(again.skipped).toBeGreaterThan(0);
  });

  it('runtime roles are unprivileged and own nothing', async () => {
    const admin = await t.admin();
    try {
      const { rows } = await admin.query<{ rolname: string; bad: boolean }>(
        `select rolname, (rolsuper or rolbypassrls or rolcreaterole or rolcreatedb) as bad
           from pg_roles where rolname in ('__short___owner', '__short___app', '__short___worker') order by rolname`,
      );
      expect(rows).toEqual([
        { rolname: '__short___app', bad: false },
        { rolname: '__short___owner', bad: false },
        { rolname: '__short___worker', bad: false },
      ]);
      const owned = await admin.query(
        `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = '__short__' and pg_get_userbyid(c.relowner) <> '__short___owner'`,
      );
      expect(owned.rowCount).toBe(0);
      // No RLS bypass setting exists anywhere in the schema.
      const fns = await admin.query(
        `select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = '__short__' and p.prosrc ilike '%bypass%'`,
      );
      expect(fns.rowCount).toBe(0);
    } finally {
      await admin.end();
    }
  });

  it('audit events use uuidv7 keys and are append-only', async () => {
    const org = randomUUID();
    const db = t.db('__short___app');
    const row = await withTenant(db, org, (trx) =>
      trx
        .insertInto('__short__.audit_events')
        .values({
          organization_id: org,
          actor_membership_id: null,
          action: 'test.created',
          target_type: 'probe',
          target_id: 'x',
          request_id: null,
        })
        .returning('audit_id')
        .executeTakeFirstOrThrow(),
    );
    expect(row.audit_id[14]).toBe('7');
    const owner = t.pool('__short___owner', 1);
    const c = await owner.connect();
    try {
      await c.query('begin');
      await c.query("select set_config('app.current_organization_id', $1, true)", [org]);
      await expect(
        c.query("update __short__.audit_events set action = 'test.changed'"),
      ).rejects.toMatchObject({ code: '42501' });
      await c.query('rollback');
    } finally {
      c.release();
    }
  });

  it('the API role cannot write the branch projection or the inbox', async () => {
    const org = randomUUID();
    const db = t.db('__short___app');
    await expect(
      withTenant(db, org, (trx) =>
        trx
          .insertInto('__short__.processed_events')
          .values({ consumer_name: '__short__.test', event_id: randomUUID() })
          .execute(),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      withTenant(db, org, (trx) =>
        upsertBranchRef(trx, {
          organizationId: org,
          branchId: randomUUID(),
          branchKey: 'main',
          status: 'active',
          version: 1,
          changedAt: new Date().toISOString(),
        }),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
});

describe('branch projection', () => {
  const org = randomUUID();
  const branchId = randomUUID();
  const ref = (version: number, status: BranchRef['status'], key = 'hq'): BranchRef => ({
    organizationId: org,
    branchId,
    branchKey: key,
    status,
    version,
    changedAt: new Date().toISOString(),
  });

  it('applies newer versions and ignores older or equal ones (out of order, replays)', async () => {
    const db = t.db('__short___worker');
    const up = (b: BranchRef) => withTenant(db, org, (trx) => upsertBranchRef(trx, b));
    expect(await up(ref(2, 'active', 'hq-2'))).toBe(true);
    expect(await up(ref(1, 'active', 'hq'))).toBe(false);
    expect(await up(ref(2, 'inactive'))).toBe(false);
    expect(await up(ref(3, 'closed', 'hq-3'))).toBe(true);
    const row = await withTenant(db, org, (trx) =>
      trx.selectFrom('__short__.branch_refs').selectAll().executeTakeFirstOrThrow(),
    );
    expect({ key: row.branch_key, status: row.status, version: row.version }).toEqual({
      key: 'hq-3',
      status: 'closed',
      version: '3',
    });
  });

  it('runs an effect at most once per (consumer, event), even in parallel', async () => {
    const db = t.db('__short___worker', 4);
    const eventId = randomUUID();
    let effects = 0;
    const results = await Promise.allSettled(
      Array.from({ length: 4 }, () =>
        processOnce(db, '__short__.test', eventId, org, () => {
          effects += 1;
          return Promise.resolve();
        }),
      ),
    );
    const applied = results.filter((r) => r.status === 'fulfilled' && r.value).length;
    expect(applied).toBe(1);
    expect(effects).toBe(1);
  });

  it('processOnce rejects a non-UUID organization before touching the database', async () => {
    const db = t.db('__short___worker');
    await expect(
      processOnce(db, '__short__.test', randomUUID(), 'not-a-uuid', () => Promise.resolve()),
    ).rejects.toThrow(/UUID/);
  });
});
