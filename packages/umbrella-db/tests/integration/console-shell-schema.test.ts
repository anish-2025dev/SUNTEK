import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createIdentity,
  createMembership,
  createOrg,
  createPlatformAdmin,
  createProduct,
} from '../../src/fixtures.js';
import { createTestDatabase, type TestDatabase } from '../../src/testing.js';

let t: TestDatabase;
let admin: pg.Client;
let productId: string;
let creator: string;

beforeAll(async () => {
  t = await createTestDatabase();
  admin = await t.admin();
  productId = (await createProduct(admin)).productId;
  creator = (await createPlatformAdmin(admin, 'super_admin')).identityId;
});
afterAll(async () => {
  await admin.end();
  await t.drop(); // also closes the role pools
});

async function code(fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn();
    return undefined;
  } catch (err) {
    return (err as { code?: string }).code;
  }
}

const INSERT_MANIFEST = `insert into umbrella.product_manifests (product_id, manifest, manifest_sha256, created_by)
  values ($1, '{"schemaVersion":1}', $2, $3) returning manifest_id`;

async function manifest(pid = productId, hash = randomBytes(32)): Promise<string> {
  const r = await admin.query<{ manifest_id: string }>(INSERT_MANIFEST, [pid, hash, creator]);
  return r.rows[0]?.manifest_id ?? '';
}

describe('console/shell schema (migration 0009)', () => {
  it('versions organizations and validates the status reason code', async () => {
    const org = await createOrg(admin);
    const r = await admin.query<{ version: string }>(
      'select version from umbrella.organizations where organization_id = $1',
      [org.organizationId],
    );
    expect(r.rows[0]?.version).toBe('1');
    const setReason = () =>
      admin.query(
        `update umbrella.organizations set status_reason_code = 'bad code' where organization_id = $1`,
        [org.organizationId],
      );
    expect(await code(setReason)).toBe('23514');
  });

  it('keeps product manifests append-only with uuidv7 keys and one row per hash', async () => {
    const id = await manifest();
    expect(id[14]).toBe('7');
    const update = () =>
      admin.query(`update umbrella.product_manifests set manifest = '{}' where manifest_id = $1`, [
        id,
      ]);
    const remove = () =>
      admin.query('delete from umbrella.product_manifests where manifest_id = $1', [id]);
    expect(await code(update)).toBe('23001');
    expect(await code(remove)).toBe('23001');
    const hash = randomBytes(32);
    await manifest(productId, hash);
    expect(await code(() => manifest(productId, hash))).toBe('23505');
  });

  it('pins only a manifest that belongs to the same product (validated FK)', async () => {
    const own = await manifest();
    const pin = (pid: string) =>
      admin.query('update umbrella.products set active_manifest_id = $1 where product_id = $2', [
        own,
        pid,
      ]);
    await pin(productId);
    const other = await createProduct(admin);
    expect(await code(() => pin(other.productId))).toBe('23503');
    const fk = await admin.query<{ convalidated: boolean }>(
      `select convalidated from pg_constraint where conname = 'products_active_manifest_fk'`,
    );
    expect(fk.rows[0]?.convalidated).toBe(true);
  });

  it('lets the tenant role read manifests and only the control role write them, under FORCE RLS', async () => {
    const rls = await admin.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `select relrowsecurity, relforcerowsecurity from pg_class where oid = 'umbrella.product_manifests'::regclass`,
    );
    expect(rls.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    await manifest();
    const tenant = t.pool('umbrella_tenant_svc', 1);
    const control = t.pool('umbrella_control_svc', 1);
    const seen = await tenant.query<{ n: number }>(
      'select count(*)::int as n from umbrella.product_manifests',
    );
    expect(seen.rows[0]?.n).toBeGreaterThan(0);
    const args = [productId, randomBytes(32), creator];
    expect(await code(() => tenant.query(INSERT_MANIFEST, args))).toBe('42501');
    expect((await control.query(INSERT_MANIFEST, args)).rowCount).toBe(1);
  });

  it('gives the control role only column-limited access to customer sessions', async () => {
    const org = await createOrg(admin);
    const identityId = await createIdentity(admin);
    const membershipId = await createMembership(admin, org.organizationId, identityId);
    const s = await admin.query<{ sid: string }>(
      `insert into identity.sessions (identity_id, organization_id, membership_id, token_family_id, refresh_token_hash, expires_at)
       values ($1, $2, $3, $4, $5, now() + interval '1 day') returning sid`,
      [identityId, org.organizationId, membershipId, randomUUID(), randomBytes(32)],
    );
    const sid = s.rows[0]?.sid ?? '';
    const control = t.pool('umbrella_control_svc', 1);
    const readAll = () => control.query('select * from identity.sessions where sid = $1', [sid]);
    const extend = () =>
      control.query('update identity.sessions set expires_at = now() where sid = $1', [sid]);
    expect(await code(readAll)).toBe('42501');
    expect(await code(extend)).toBe('42501');
    const r = await control.query<{ sid: string }>(
      `update identity.sessions set revoked_at = now(), revoke_reason = 'organization_suspended', refresh_token_hash = null
       where organization_id = $1 and revoked_at is null returning sid`,
      [org.organizationId],
    );
    expect(r.rows.map((x) => x.sid)).toEqual([sid]);
  });

  it('exposes member sessions to the tenant role only through the org-scoped view', async () => {
    const orgA = await createOrg(admin);
    const orgB = await createOrg(admin);
    const sessionIn = async (orgId: string, revoked = false) => {
      const identityId = await createIdentity(admin);
      const membershipId = await createMembership(admin, orgId, identityId);
      const r = await admin.query<{ sid: string }>(
        `insert into identity.sessions (identity_id, organization_id, membership_id, token_family_id, refresh_token_hash, expires_at, revoked_at)
         values ($1, $2, $3, $4, $5, now() + interval '1 day', $6) returning sid`,
        [
          identityId,
          orgId,
          membershipId,
          randomUUID(),
          randomBytes(32),
          revoked ? new Date() : null,
        ],
      );
      return r.rows[0]?.sid ?? '';
    };
    const liveA = await sessionIn(orgA.organizationId);
    await sessionIn(orgA.organizationId, true);
    await sessionIn(orgB.organizationId);
    const tenant = t.pool('umbrella_tenant_svc', 1);
    const client = await tenant.connect();
    try {
      const noContext = await client.query('select sid from umbrella.member_session_context');
      expect(noContext.rowCount).toBe(0);
      await client.query('begin');
      await client.query(`select set_config('app.current_organization_id', $1, true)`, [
        orgA.organizationId,
      ]);
      const seen = await client.query<{ sid: string }>(
        'select sid from umbrella.member_session_context',
      );
      expect(seen.rows.map((r) => r.sid)).toEqual([liveA]);
      await client.query('commit');
      const cols = await client.query<{ column_name: string }>(
        `select column_name from information_schema.columns where table_schema = 'umbrella' and table_name = 'member_session_context' order by 1`,
      );
      expect(cols.rows.map((c) => c.column_name)).toEqual([
        'identity_id',
        'identity_status',
        'issuer_subject',
        'membership_id',
        'organization_id',
        'sid',
      ]);
      expect(await code(() => client.query('select 1 from identity.sessions limit 1'))).toBe(
        '42501',
      );
      const priv = await client.query<{ w: boolean }>(
        `select has_table_privilege('umbrella.member_session_context', 'INSERT, UPDATE, DELETE') as w`,
      );
      expect(priv.rows[0]?.w).toBe(false);
    } finally {
      client.release();
    }
  });
});
