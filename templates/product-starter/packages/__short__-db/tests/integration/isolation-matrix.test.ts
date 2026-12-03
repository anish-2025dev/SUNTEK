import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import {
  createTestDatabase,
  insertStatement,
  ISOLATION_FIXTURES,
  listTables,
  NON_TENANT_TABLES,
  type TableInfo,
  type TestDatabase,
} from '../../src/testing.js';
import { __SHORT___RUNTIME_ROLES } from '../../src/bootstrap.js';

/**
 * Tenant A vs tenant B for every tenant table and every runtime role (CLAUDE.md §5.3): SELECT, INSERT,
 * UPDATE and DELETE never cross tenants, a missing tenant context matches nothing, and a pooled
 * connection never carries one tenant's context into the next transaction.
 */
let t: TestDatabase;
let tables: TableInfo[];
const orgA = randomUUID();
const orgB = randomUUID();

async function inTenant<T>(
  client: pg.PoolClient | pg.Client,
  org: string | null,
  fn: () => Promise<T>,
): Promise<T> {
  await client.query('begin');
  try {
    if (org)
      await client.query("select set_config('app.current_organization_id', $1, true)", [org]);
    const out = await fn();
    await client.query('commit');
    return out;
  } catch (err) {
    await client.query('rollback');
    throw err;
  }
}

async function privileges(role: string, table: string): Promise<Set<string>> {
  const admin = await t.admin();
  try {
    const out = new Set<string>();
    for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
      const { rows } = await admin.query<{ ok: boolean }>(
        'select has_table_privilege($1, $2, $3) as ok',
        [role, `__short__.${table}`, p],
      );
      if (rows[0]?.ok) out.add(p);
    }
    return out;
  } finally {
    await admin.end();
  }
}

beforeAll(async () => {
  t = await createTestDatabase();
  const admin = await t.admin();
  try {
    tables = await listTables(admin);
  } finally {
    await admin.end();
  }
  // Seed one row per tenant per table as the owner (FORCE RLS applies to the owner too).
  const owner = t.pool('__short___owner', 1);
  const c = await owner.connect();
  try {
    for (const table of tables.filter((x) => x.tenant)) {
      const fixture = ISOLATION_FIXTURES[table.name];
      if (!fixture) continue;
      for (const org of [orgA, orgB]) {
        await inTenant(c, org, async () => {
          await c.query(insertStatement(c, table.name, fixture(org)));
        });
      }
    }
  } finally {
    c.release();
  }
});

afterAll(async () => {
  await t.drop();
});

describe('isolation matrix coverage', () => {
  it('classifies every table: tenant tables have fixtures, others are justified', () => {
    expect(tables.length).toBeGreaterThan(0);
    for (const table of tables) {
      if (table.tenant) expect(ISOLATION_FIXTURES, table.name).toHaveProperty(table.name);
      else expect(NON_TENANT_TABLES, table.name).toHaveProperty(table.name);
    }
  });

  it('enables and forces row level security on every tenant table', () => {
    for (const table of tables.filter((x) => x.tenant)) {
      expect({ table: table.name, rls: table.rls, forced: table.forced }).toEqual({
        table: table.name,
        rls: true,
        forced: true,
      });
    }
  });
});

describe.each(__SHORT___RUNTIME_ROLES)('tenant A vs B as %s', (role) => {
  it('never reads, writes, updates or deletes across tenants and fails closed without context', async () => {
    const pool = t.pool(role, 1);
    const c = await pool.connect();
    try {
      for (const table of tables.filter((x) => x.tenant)) {
        const fixture = ISOLATION_FIXTURES[table.name];
        if (!fixture) throw new Error(`no fixture for ${table.name}`);
        const privs = await privileges(role, table.name);
        const tbl = `__short__.${c.escapeIdentifier(table.name)}`;
        const label = `${role} ${table.name}`;

        if (privs.has('SELECT')) {
          const seen = await inTenant(c, orgA, () =>
            c.query<{ organization_id: string }>(`select organization_id from ${tbl}`),
          );
          expect(seen.rows.length, label).toBeGreaterThan(0);
          expect(new Set(seen.rows.map((r) => r.organization_id)), label).toEqual(new Set([orgA]));
          const none = await inTenant(c, null, () => c.query(`select 1 from ${tbl}`));
          expect(none.rowCount, `${label} without context`).toBe(0);
          // Pool hygiene: the transaction-local setting is gone on the reused connection.
          const after = await c.query<{ v: string | null }>(
            "select nullif(current_setting('app.current_organization_id', true), '') as v",
          );
          expect(after.rows[0]?.v ?? null, label).toBeNull();
        }

        if (privs.has('INSERT')) {
          await expect(
            inTenant(c, orgA, () => c.query(insertStatement(c, table.name, fixture(orgB)))),
            `${label} cross-tenant insert`,
          ).rejects.toMatchObject({ code: '42501' });
          await expect(
            inTenant(c, null, () => c.query(insertStatement(c, table.name, fixture(orgA)))),
            `${label} insert without context`,
          ).rejects.toMatchObject({ code: '42501' });
          await inTenant(c, orgA, () => c.query(insertStatement(c, table.name, fixture(orgA))));
        }

        if (privs.has('UPDATE')) {
          const r = await inTenant(c, orgA, () =>
            c.query(
              `update ${tbl} set organization_id = organization_id where organization_id = $1`,
              [orgB],
            ),
          );
          expect(r.rowCount, `${label} cross-tenant update`).toBe(0);
          await expect(
            inTenant(c, orgA, () =>
              c.query(`update ${tbl} set organization_id = $1 where organization_id = $2`, [
                orgB,
                orgA,
              ]),
            ),
            `${label} moving a row to another tenant`,
          ).rejects.toMatchObject({ code: '42501' });
        }

        if (privs.has('DELETE')) {
          const r = await inTenant(c, orgA, () =>
            c.query(`delete from ${tbl} where organization_id = $1`, [orgB]),
          );
          expect(r.rowCount, `${label} cross-tenant delete`).toBe(0);
        }
      }
    } finally {
      c.release();
    }
  });
});
