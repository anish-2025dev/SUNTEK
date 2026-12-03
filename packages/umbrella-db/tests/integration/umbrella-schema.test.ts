import { sql } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenant } from '@suntek/tenant-db';
import { createTestDatabase, type TestDatabase } from '@suntek/umbrella-db/testing';
import {
  createIdentity,
  createMembership,
  createOrg,
  createProduct,
  createPublishedAgreement,
  seedEveryTenantTable,
  type OrgFixture,
} from '@suntek/umbrella-db/testing';

const TENANT_TABLES = [
  'organizations',
  'branches',
  'organization_memberships',
  'roles',
  'role_permissions',
  'membership_roles',
  'invites',
  'subscriptions',
  'organization_quota_counters',
  'subscription_history',
  'agreement_acceptances',
  'support_grants',
  'telemetry_daily_rollups',
  'audit_events',
  'idempotency_records',
] as const;

let t: TestDatabase;
let admin: pg.Client;
let orgA: OrgFixture;
let orgB: OrgFixture;
let product: { productId: string; planId: string; productKey: string; agreementId: string };

beforeAll(async () => {
  t = await createTestDatabase();
  admin = await t.admin();
  const p = await createProduct(admin);
  product = { ...p, agreementId: await createPublishedAgreement(admin, p.productId) };
  orgA = await createOrg(admin);
  orgB = await createOrg(admin);
  await seedEveryTenantTable(admin, orgA, product);
  await seedEveryTenantTable(admin, orgB, product);
});
afterAll(async () => {
  await admin.end();
  await t.drop();
});

const count = (rows: unknown[]) => rows.length;

describe('schema invariants', () => {
  it('forces RLS on all 15 tenant tables and on every umbrella table carrying organization_id', async () => {
    // Control-plane tables that carry organization_id but are never reachable by the tenant role.
    const controlOnly = ['webhook_endpoints'];
    const { rows } = await admin.query<{ relname: string; rls: boolean; forced: boolean }>(
      `select c.relname, c.relrowsecurity as rls, c.relforcerowsecurity as forced
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'umbrella' and c.relkind = 'r'
          and exists (select 1 from information_schema.columns col
                       where col.table_schema = 'umbrella' and col.table_name = c.relname
                         and col.column_name = 'organization_id')`,
    );
    expect(rows.map((r) => r.relname).sort()).toEqual([...TENANT_TABLES, ...controlOnly].sort());
    expect(rows.every((r) => r.rls && r.forced)).toBe(true);
    const grants = await admin.query<{ n: number }>(
      `select count(*)::int as n from information_schema.role_table_grants
        where grantee = 'umbrella_tenant_svc' and table_schema = 'umbrella'
          and table_name = any($1::text[])`,
      [[...controlOnly, 'webhook_deliveries']],
    );
    expect(grants.rows[0]?.n).toBe(0);
  });

  it('names a role on every policy (no PUBLIC policies that could OR into other roles)', async () => {
    const { rows } = await admin.query<{ policyname: string; roles: string[] }>(
      `select policyname, roles::text[] as roles from pg_policies where schemaname = 'umbrella'`,
    );
    expect(rows.length).toBeGreaterThanOrEqual(15);
    for (const r of rows) expect(r.roles).not.toContain('public');
  });

  it('uses uuidv7() on append/event/session tables and no pgcrypto', async () => {
    const { rows } = await admin.query<{ t: string; d: string }>(
      `select table_schema || '.' || table_name as t, column_default as d from information_schema.columns
        where (table_schema, table_name, column_name) in (
          ('identity','sessions','sid'), ('identity','platform_admin_sessions','sid'), ('identity','otp_challenges','challenge_id'),
          ('umbrella','outbox_events','event_id'), ('umbrella','audit_events','audit_id'),
          ('umbrella','subscription_history','history_id'), ('umbrella','invites','invite_id'),
          ('umbrella','support_grants','grant_id'), ('umbrella','legal_hold_history','hold_event_id'),
          ('umbrella','idempotency_records','idempotency_id'), ('umbrella','agreement_acceptances','acceptance_id'))`,
    );
    expect(rows).toHaveLength(11);
    for (const r of rows) expect(r.d, r.t).toBe('uuidv7()');
    const ext = await admin.query(`select 1 from pg_extension where extname = 'pgcrypto'`);
    expect(ext.rowCount).toBe(0);
  });

  it('has no patient_portal OAuth client kind (ADR 0005)', async () => {
    await expect(
      admin.query(`insert into identity.oauth_clients (client_id, client_kind, client_type, redirect_uris, allowed_scopes, allowed_audiences)
                   values ('patient-web', 'patient_portal', 'public', array['https://x.test/cb'], array['openid'], array['healthos'])`),
    ).rejects.toThrow(/check constraint/);
  });

  it('rejects cross-tenant composite foreign keys', async () => {
    const membership = await admin.query<{ membership_id: string }>(
      `select membership_id from umbrella.organization_memberships where organization_id = $1 limit 1`,
      [orgA.organizationId],
    );
    const role = await admin.query<{ role_id: string }>(
      `select role_id from umbrella.roles where organization_id = $1`,
      [orgA.organizationId],
    );
    // org A membership + role, but org B's branch.
    await expect(
      admin.query(
        `insert into umbrella.membership_roles (organization_id, product_id, membership_id, role_id, branch_id) values ($1, $2, $3, $4, $5)`,
        [
          orgA.organizationId,
          product.productId,
          membership.rows[0]!.membership_id,
          role.rows[0]!.role_id,
          orgB.branchId,
        ],
      ),
    ).rejects.toThrow(/foreign key/);
    // quota counter for a product the org is not subscribed to.
    const other = await createProduct(admin);
    await expect(
      admin.query(
        `insert into umbrella.organization_quota_counters (organization_id, product_id, quota_key) values ($1, $2, 'x_calls')`,
        [orgA.organizationId, other.productId],
      ),
    ).rejects.toThrow(/foreign key/);
  });
});

describe('tenant RLS negative suite (umbrella_tenant_svc)', () => {
  it.each(TENANT_TABLES)(
    '%s: sees only its own rows, nothing without or with empty context',
    async (table) => {
      const db = t.db('umbrella_tenant_svc', 1);
      const q = sql<{
        organization_id: string;
      }>`select organization_id from ${sql.table(`umbrella.${table}`)}`;
      const own = await withTenant(db, orgA.organizationId, (trx) => q.execute(trx));
      expect(count(own.rows)).toBeGreaterThan(0);
      expect(own.rows.every((r) => r.organization_id === orgA.organizationId)).toBe(true);
      expect(count((await q.execute(db)).rows)).toBe(0);
      const empty = await db.transaction().execute(async (trx) => {
        await sql`select set_config('app.current_organization_id', '', true)`.execute(trx);
        return q.execute(trx);
      });
      expect(count(empty.rows)).toBe(0);
    },
  );

  it('cannot insert rows for another tenant (WITH CHECK)', async () => {
    const db = t.db('umbrella_tenant_svc', 1);
    await expect(
      withTenant(db, orgA.organizationId, (trx) =>
        sql`insert into umbrella.audit_events (actor_kind, action_key, target_type, organization_id, request_id)
            values ('system', 'x.y', 'org', ${orgB.organizationId}, 'r')`.execute(trx),
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(
      withTenant(db, orgA.organizationId, (trx) =>
        sql`insert into umbrella.idempotency_records (organization_id, scope_key, idempotency_key, request_sha256, expires_at)
            values (${orgB.organizationId}, 'x', 'kkkkkkkkkkkkkkkkkkkk', ${Buffer.alloc(32)}, now() + interval '1 hour')`.execute(
          trx,
        ),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('cannot update another tenant’s rows (zero rows affected) or move a row to another tenant', async () => {
    const db = t.db('umbrella_tenant_svc', 1);
    const res = await withTenant(db, orgA.organizationId, (trx) =>
      sql`update umbrella.support_grants set status = 'denied' where organization_id = ${orgB.organizationId}`.execute(
        trx,
      ),
    );
    expect(res.numAffectedRows).toBe(0n);
    await expect(
      withTenant(db, orgA.organizationId, (trx) =>
        sql`update umbrella.support_grants set organization_id = ${orgB.organizationId}`.execute(
          trx,
        ),
      ),
    ).rejects.toThrow(/row-level security|permission denied/);
  });

  it('has no DELETE privilege and no access to non-tenant tables', async () => {
    const db = t.db('umbrella_tenant_svc', 1);
    await expect(
      withTenant(db, orgA.organizationId, (trx) =>
        sql`delete from umbrella.subscriptions`.execute(trx),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      withTenant(db, orgA.organizationId, (trx) =>
        sql`select * from umbrella.customers`.execute(trx),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      withTenant(db, orgA.organizationId, (trx) =>
        sql`select * from identity.identities`.execute(trx),
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it('control and worker roles cannot read identity PII tables', async () => {
    await expect(
      sql`select * from identity.identities`.execute(t.db('umbrella_control_svc', 1)),
    ).rejects.toThrow(/permission denied/);
    await expect(
      sql`select * from identity.sessions`.execute(t.db('umbrella_worker_svc', 1)),
    ).rejects.toThrow(/permission denied/);
    await expect(
      sql`select * from umbrella.customers`.execute(t.db('umbrella_worker_svc', 1)),
    ).rejects.toThrow(/permission denied/);
  });
});

describe('immutability triggers', () => {
  it.each(['subscription_history', 'audit_events', 'agreement_acceptances'])(
    '%s rejects UPDATE and DELETE even for superuser',
    async (table) => {
      await expect(
        admin.query(`update umbrella.${table} set organization_id = organization_id`),
      ).rejects.toThrow(/append-only/);
      await expect(admin.query(`delete from umbrella.${table}`)).rejects.toThrow(/append-only/);
    },
  );

  it('published agreements are immutable; only published -> retired is allowed', async () => {
    await expect(
      admin.query(
        `update umbrella.product_agreements set body_sha256 = $1 where agreement_id = $2`,
        [Buffer.alloc(32), product.agreementId],
      ),
    ).rejects.toThrow(/immutable/);
    await expect(
      admin.query(
        `update umbrella.product_agreements set status = 'retired', version = 9 where agreement_id = $1`,
        [product.agreementId],
      ),
    ).rejects.toThrow(/immutable/);
    await expect(
      admin.query(`delete from umbrella.product_agreements where agreement_id = $1`, [
        product.agreementId,
      ]),
    ).rejects.toThrow();
    await admin.query(
      `update umbrella.product_agreements set status = 'retired' where agreement_id = $1`,
      [product.agreementId],
    );
    await expect(
      admin.query(
        `update umbrella.product_agreements set status = 'published' where agreement_id = $1`,
        [product.agreementId],
      ),
    ).rejects.toThrow(/immutable/);
  });
});

describe('last active owner guard', () => {
  it('blocks demoting or removing the final active owner', async () => {
    const org = await createOrg(admin);
    const m = await createMembership(admin, org.organizationId, await createIdentity(admin));
    await expect(
      admin.query(
        `update umbrella.organization_memberships set is_owner = false where membership_id = $1`,
        [m],
      ),
    ).rejects.toThrow(/final active organization owner/);
    await expect(
      admin.query(
        `update umbrella.organization_memberships set status = 'removed' where membership_id = $1`,
        [m],
      ),
    ).rejects.toThrow(/final active organization owner/);
    await expect(
      admin.query(`delete from umbrella.organization_memberships where membership_id = $1`, [m]),
    ).rejects.toThrow(/final active organization owner/);
  });

  it('allows handoff when another active owner exists', async () => {
    const org = await createOrg(admin);
    const m1 = await createMembership(admin, org.organizationId, await createIdentity(admin));
    await createMembership(admin, org.organizationId, await createIdentity(admin));
    await admin.query(
      `update umbrella.organization_memberships set is_owner = false where membership_id = $1`,
      [m1],
    );
  });

  it('serialises concurrent demotions of the last two owners: exactly one succeeds', async () => {
    const org = await createOrg(admin);
    const m1 = await createMembership(admin, org.organizationId, await createIdentity(admin));
    const m2 = await createMembership(admin, org.organizationId, await createIdentity(admin));
    const db = t.db('umbrella_tenant_svc', 4);
    const owner = t.pool('umbrella_owner', 1);
    await owner.query(
      `grant update (is_owner, status) on umbrella.organization_memberships to umbrella_tenant_svc`,
    );
    const demote = (id: string) =>
      withTenant(db, org.organizationId, async (trx) => {
        await sql`select pg_sleep(0.05)`.execute(trx);
        return sql`update umbrella.organization_memberships set is_owner = false where membership_id = ${id}`.execute(
          trx,
        );
      });
    const results = await Promise.allSettled([demote(m1), demote(m2)]);
    await owner.query(
      `revoke update (is_owner, status) on umbrella.organization_memberships from umbrella_tenant_svc`,
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected');
    expect(String(rejected?.reason)).toMatch(/final active organization owner/);
    const { rows } = await admin.query(
      `select 1 from umbrella.organization_memberships where organization_id = $1 and is_owner and status = 'active'`,
      [org.organizationId],
    );
    expect(rows).toHaveLength(1);
  });
});
