import { writeFile, mkdtemp, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '@suntek/db-migrate';
import { withTenant } from '@suntek/tenant-db';
import { UMBRELLA_RUNTIME_ROLES } from '../../../src/db/bootstrap.js';
import { MIGRATIONS_DIR, createTestDatabase, type TestDatabase } from '../support/database.js';

let t: TestDatabase;

beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(async () => {
  await t.drop();
});

describe('database bootstrap (V4 §7)', () => {
  it('runs on PostgreSQL 18 with native uuidv7()', async () => {
    const admin = await t.admin();
    const { rows } = await admin.query<{ v: string; u: string }>(
      "select current_setting('server_version_num') as v, uuidv7()::text as u",
    );
    await admin.end();
    expect(Number(rows[0]?.v)).toBeGreaterThanOrEqual(180000);
    expect(rows[0]?.u).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
  });

  it('creates runtime roles without superuser, bypassrls, createrole or createdb', async () => {
    const admin = await t.admin();
    const { rows } = await admin.query<{ rolname: string; bad: boolean }>(
      `select rolname, (rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolreplication) as bad
         from pg_roles where rolname = any($1)`,
      [[...UMBRELLA_RUNTIME_ROLES, 'umbrella_owner']],
    );
    await admin.end();
    expect(rows).toHaveLength(5);
    expect(rows.every((r) => !r.bad)).toBe(true);
  });

  it('runtime roles own nothing and cannot create objects', async () => {
    for (const role of UMBRELLA_RUNTIME_ROLES) {
      const db = t.db(role, 1);
      const owned = await sql<{
        n: string;
      }>`select count(*)::text as n from pg_class c join pg_roles r on r.oid = c.relowner where r.rolname = current_user`.execute(
        db,
      );
      expect(owned.rows[0]?.n).toBe('0');
      await expect(
        sql`create table public.x_${sql.raw(role)} (id int)`.execute(db),
      ).rejects.toThrow(/permission denied/);
      await expect(sql`create table umbrella.x (id int)`.execute(db)).rejects.toThrow(
        /permission denied/,
      );
    }
  });

  it('never defines an app.rls_bypass setting', async () => {
    const admin = await t.admin();
    const { rows } = await admin.query(
      "select 1 from pg_db_role_setting where array_to_string(setconfig, ',') ilike '%rls_bypass%'",
    );
    await admin.end();
    expect(rows).toHaveLength(0);
  });
});

describe('migration runner', () => {
  it('is idempotent on re-run', async () => {
    const r = await migrate(t.url('umbrella_owner'), MIGRATIONS_DIR);
    expect(r.applied).toEqual([]);
    expect(r.skipped).toBeGreaterThan(0);
  });

  it('refuses an edited, already-applied migration', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mig-'));
    await cp(MIGRATIONS_DIR, dir, { recursive: true });
    await writeFile(path.join(dir, '0001_schemas.sql'), '-- tampered\nselect 1;');
    await expect(migrate(t.url('umbrella_owner'), dir)).rejects.toThrow(/checksum mismatch/);
  });

  it('serialises concurrent runners with an advisory lock', async () => {
    const results = await Promise.all(
      [1, 2, 3].map(() => migrate(t.url('umbrella_owner'), MIGRATIONS_DIR)),
    );
    expect(results.every((r) => r.applied.length === 0)).toBe(true);
  });
});

describe('withTenant (transaction-local RLS context)', () => {
  beforeAll(async () => {
    // A scratch RLS table shaped like every tenant table, created by the owner.
    const admin = await t.admin();
    await admin.query('set role umbrella_owner');
    await admin.query(`
      create table umbrella.scratch (
        organization_id uuid not null,
        id uuid primary key default uuidv7(),
        note text not null
      );
      alter table umbrella.scratch enable row level security;
      alter table umbrella.scratch force row level security;
      create policy scratch_tenant on umbrella.scratch to umbrella_tenant_svc
        using (organization_id = nullif(current_setting('app.current_organization_id', true), '')::uuid)
        with check (organization_id = nullif(current_setting('app.current_organization_id', true), '')::uuid);
      grant select, insert, update, delete on umbrella.scratch to umbrella_tenant_svc;
    `);
    await admin.end();
  });

  const orgA = '0193a1b2-0000-7000-8000-00000000000a';
  const orgB = '0193a1b2-0000-7000-8000-00000000000b';

  it('isolates tenants and fails closed without context', async () => {
    const db = t.db('umbrella_tenant_svc', 1);
    await withTenant(db, orgA, (trx) =>
      sql`insert into umbrella.scratch (organization_id, note) values (${orgA}, 'a')`.execute(trx),
    );
    await withTenant(db, orgB, (trx) =>
      sql`insert into umbrella.scratch (organization_id, note) values (${orgB}, 'b')`.execute(trx),
    );
    const seenByA = await withTenant(db, orgA, (trx) =>
      sql<{ note: string }>`select note from umbrella.scratch`.execute(trx),
    );
    expect(seenByA.rows.map((r) => r.note)).toEqual(['a']);
    const noContext = await sql`select note from umbrella.scratch`.execute(db);
    expect(noContext.rows).toHaveLength(0);
    await expect(
      withTenant(db, orgA, (trx) =>
        sql`insert into umbrella.scratch (organization_id, note) values (${orgB}, 'x')`.execute(
          trx,
        ),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('never leaks context to the next user of a pooled connection', async () => {
    const db = t.db('umbrella_tenant_svc', 1); // single connection forces reuse
    await withTenant(db, orgA, (trx) => sql`select 1`.execute(trx));
    const after = await sql<{
      v: string | null;
    }>`select nullif(current_setting('app.current_organization_id', true), '') as v`.execute(db);
    expect(after.rows[0]?.v).toBeNull();
    const rows = await sql`select note from umbrella.scratch`.execute(db);
    expect(rows.rows).toHaveLength(0);
  });

  it('clears context after a rolled-back transaction', async () => {
    const db = t.db('umbrella_tenant_svc', 1);
    await expect(withTenant(db, orgA, () => Promise.reject(new Error('boom')))).rejects.toThrow(
      'boom',
    );
    const after = await sql<{
      v: string | null;
    }>`select nullif(current_setting('app.current_organization_id', true), '') as v`.execute(db);
    expect(after.rows[0]?.v).toBeNull();
  });
});
