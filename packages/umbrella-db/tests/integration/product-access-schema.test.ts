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
  await t.drop();
});

async function code(fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn();
    return undefined;
  } catch (err) {
    return (err as { code?: string }).code;
  }
}

/** Runs statements as the tenant role inside one transaction with the org GUC set (withTenant). */
async function asTenant<T>(orgId: string | null, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await t.pool('umbrella_tenant_svc', 2).connect();
  try {
    await c.query('begin');
    if (orgId) await c.query(`select set_config('app.current_organization_id', $1, true)`, [orgId]);
    const out = await fn(c);
    await c.query('commit');
    return out;
  } catch (err) {
    await c.query('rollback');
    throw err;
  } finally {
    c.release();
  }
}

async function version(membershipId: string): Promise<number> {
  const r = await admin.query<{ v: string }>(
    'select membership_version as v from umbrella.organization_memberships where membership_id = $1',
    [membershipId],
  );
  return Number(r.rows[0]?.v);
}

async function role(orgId: string, key = `r_${randomBytes(4).toString('hex')}`): Promise<string> {
  const r = await admin.query<{ role_id: string }>(
    `insert into umbrella.roles (organization_id, product_id, role_key, display_name, is_system)
     values ($1, $2, $3, 'Role', true) returning role_id`,
    [orgId, productId, key],
  );
  return r.rows[0]?.role_id ?? '';
}

const INSERT_CATALOG = `insert into umbrella.product_access_catalogs (product_id, catalog, catalog_sha256, created_by)
  values ($1, '{"schemaVersion":1}', $2, $3) returning catalog_id`;

describe('product access schema (migration 0010)', () => {
  it('keeps access catalogs append-only, uuidv7-keyed, unique per hash and pinned per product', async () => {
    const r = await admin.query<{ catalog_id: string }>(INSERT_CATALOG, [
      productId,
      randomBytes(32),
      creator,
    ]);
    const id = r.rows[0]?.catalog_id ?? '';
    expect(id[14]).toBe('7');
    expect(
      await code(() =>
        admin.query(
          `update umbrella.product_access_catalogs set catalog = '{}' where catalog_id = $1`,
          [id],
        ),
      ),
    ).toBe('23001');
    expect(
      await code(() =>
        admin.query('delete from umbrella.product_access_catalogs where catalog_id = $1', [id]),
      ),
    ).toBe('23001');
    const hash = randomBytes(32);
    await admin.query(INSERT_CATALOG, [productId, hash, creator]);
    expect(await code(() => admin.query(INSERT_CATALOG, [productId, hash, creator]))).toBe('23505');
    await admin.query(
      'update umbrella.products set active_access_catalog_id = $1 where product_id = $2',
      [id, productId],
    );
    const other = await createProduct(admin);
    expect(
      await code(() =>
        admin.query(
          'update umbrella.products set active_access_catalog_id = $1 where product_id = $2',
          [id, other.productId],
        ),
      ),
    ).toBe('23503');
  });

  it('lets only the control role read or write catalogs (FORCE RLS)', async () => {
    const rls = await admin.query<{ relforcerowsecurity: boolean }>(
      `select relforcerowsecurity from pg_class where oid = 'umbrella.product_access_catalogs'::regclass`,
    );
    expect(rls.rows[0]?.relforcerowsecurity).toBe(true);
    const org = await createOrg(admin);
    expect(
      await code(() =>
        asTenant(org.organizationId, (c) =>
          c.query('select 1 from umbrella.product_access_catalogs'),
        ),
      ),
    ).toBe('42501');
    const control = t.pool('umbrella_control_svc', 1);
    expect(
      (await control.query(INSERT_CATALOG, [productId, randomBytes(32), creator])).rowCount,
    ).toBe(1);
  });

  it('bumps membership_version on every role grant, revoke and privilege change', async () => {
    const org = await createOrg(admin);
    const m = await createMembership(admin, org.organizationId, await createIdentity(admin), false);
    const roleId = await role(org.organizationId);
    expect(await version(m)).toBe(1);
    await asTenant(org.organizationId, (c) =>
      c.query(
        `insert into umbrella.membership_roles (organization_id, product_id, membership_id, role_id, branch_id)
         values ($1, $2, $3, $4, $5)`,
        [org.organizationId, productId, m, roleId, org.branchId],
      ),
    );
    expect(await version(m)).toBe(2);
    await asTenant(org.organizationId, (c) =>
      c.query('delete from umbrella.membership_roles where membership_id = $1', [m]),
    );
    expect(await version(m)).toBe(3);
    await asTenant(org.organizationId, (c) =>
      c.query(
        'update umbrella.organization_memberships set is_admin = true where membership_id = $1',
        [m],
      ),
    );
    expect(await version(m)).toBe(4);
    // An explicit version change is not bumped twice; an unrelated update does not bump at all.
    await admin.query(
      `update umbrella.organization_memberships set status = 'suspended', membership_version = 10 where membership_id = $1`,
      [m],
    );
    expect(await version(m)).toBe(10);
    await admin.query(
      'update umbrella.organization_memberships set is_primary_billing = false where membership_id = $1',
      [m],
    );
    expect(await version(m)).toBe(10);
  });

  it('keeps tenant administration inside its own organization', async () => {
    const a = await createOrg(admin);
    const b = await createOrg(admin);
    const mB = await createMembership(admin, b.organizationId, await createIdentity(admin), false);
    const roleB = await role(b.organizationId);
    // Insert a branch into another org: rejected by RLS WITH CHECK.
    expect(
      await code(() =>
        asTenant(a.organizationId, (c) =>
          c.query(
            `insert into umbrella.branches (organization_id, branch_key, display_name) values ($1, 'x-b', 'X Branch')`,
            [b.organizationId],
          ),
        ),
      ),
    ).toBe('42501');
    // Update another org's branch: invisible, so nothing changes.
    const upd = await asTenant(a.organizationId, (c) =>
      c.query(`update umbrella.branches set display_name = 'Hacked' where branch_id = $1`, [
        b.branchId,
      ]),
    );
    expect(upd.rowCount).toBe(0);
    // Grant a role in another org.
    expect(
      await code(() =>
        asTenant(a.organizationId, (c) =>
          c.query(
            `insert into umbrella.membership_roles (organization_id, product_id, membership_id, role_id) values ($1, $2, $3, $4)`,
            [b.organizationId, productId, mB, roleB],
          ),
        ),
      ),
    ).toBe('42501');
    // Without the org GUC the tenant sees nothing and writes nothing (fail closed).
    const none = await asTenant(null, (c) => c.query('select 1 from umbrella.branches'));
    expect(none.rowCount).toBe(0);
    // Column limits: branch keys and owner flags are not tenant-writable.
    expect(
      await code(() =>
        asTenant(a.organizationId, (c) =>
          c.query(`update umbrella.branches set branch_key = 'zz' where branch_id = $1`, [
            a.branchId,
          ]),
        ),
      ),
    ).toBe('42501');
    expect(
      await code(() =>
        asTenant(a.organizationId, (c) =>
          c.query(
            'update umbrella.organization_memberships set is_owner = true where organization_id = $1',
            [a.organizationId],
          ),
        ),
      ),
    ).toBe('42501');
    // Organizations: only the employee sign-in code, only in the current organization.
    expect(
      (
        await asTenant(a.organizationId, (c) =>
          c.query(`update umbrella.organizations set login_code = $2 where organization_id = $1`, [
            a.organizationId,
            `T${randomBytes(4).toString('hex').toUpperCase()}`,
          ]),
        )
      ).rowCount,
    ).toBe(1);
    expect(
      (
        await asTenant(a.organizationId, (c) =>
          c.query(
            `update umbrella.organizations set login_code = 'ZZZZ9999' where organization_id = $1`,
            [b.organizationId],
          ),
        )
      ).rowCount,
    ).toBe(0);
    expect(
      await code(() =>
        asTenant(a.organizationId, (c) =>
          c.query(
            `update umbrella.organizations set status = 'suspended' where organization_id = $1`,
            [a.organizationId],
          ),
        ),
      ),
    ).toBe('42501');
    const ok = await asTenant(a.organizationId, (c) =>
      c.query(
        `update umbrella.branches set display_name = 'Renamed', version = version + 1 where branch_id = $1`,
        [a.branchId],
      ),
    );
    expect(ok.rowCount).toBe(1);
  });

  it('provisions phone identities through the narrow function only', async () => {
    const org = await createOrg(admin);
    const hash = randomBytes(32);
    const provision = (id = randomUUID()) =>
      asTenant(org.organizationId, (c) =>
        c.query<{ id: string }>('select umbrella.provision_phone_identity($1, $2, $3, $4) as id', [
          id,
          randomBytes(16).toString('hex'),
          randomBytes(40),
          hash,
        ]),
      );
    const wanted = randomUUID();
    const first = await provision(wanted);
    expect(first.rows[0]?.id).toBe(wanted);
    const again = await provision();
    expect(again.rows[0]?.id).toBe(wanted);
    expect(
      await code(() =>
        asTenant(org.organizationId, (c) =>
          c.query('select umbrella.provision_phone_identity($1, $2, $3, $4)', [
            randomUUID(),
            randomBytes(16).toString('hex'),
            randomBytes(40),
            randomBytes(8),
          ]),
        ),
      ),
    ).toBe('23514');
    expect(
      await code(() =>
        asTenant(org.organizationId, (c) =>
          c.query('insert into identity.identities (issuer_subject) values ($1)', [
            randomBytes(16).toString('hex'),
          ]),
        ),
      ),
    ).toBe('42501');
    const control = t.pool('umbrella_control_svc', 1);
    expect(
      await code(() =>
        control.query('select umbrella.provision_phone_identity($1, $2, $3, $4)', [
          randomUUID(),
          randomBytes(16).toString('hex'),
          randomBytes(40),
          randomBytes(32),
        ]),
      ),
    ).toBe('42501');
  });

  it('revokes only the sessions of one member of the current organization', async () => {
    const a = await createOrg(admin);
    const b = await createOrg(admin);
    const session = async (orgId: string, membershipId: string, identityId: string) => {
      const r = await admin.query<{ sid: string }>(
        `insert into identity.sessions (identity_id, organization_id, membership_id, token_family_id, refresh_token_hash, expires_at)
         values ($1, $2, $3, $4, $5, now() + interval '1 day') returning sid`,
        [identityId, orgId, membershipId, randomUUID(), randomBytes(32)],
      );
      return r.rows[0]?.sid ?? '';
    };
    const iA = await createIdentity(admin);
    const mA = await createMembership(admin, a.organizationId, iA, false);
    const iA2 = await createIdentity(admin);
    const mA2 = await createMembership(admin, a.organizationId, iA2, false);
    const iB = await createIdentity(admin);
    const mB = await createMembership(admin, b.organizationId, iB, false);
    const sA = await session(a.organizationId, mA, iA);
    await session(a.organizationId, mA2, iA2);
    await session(b.organizationId, mB, iB);
    const revoke = (orgId: string | null, membershipId: string, reason = 'member_removed') =>
      asTenant(orgId, (c) =>
        c.query<{ sid: string }>('select umbrella.revoke_member_sessions($1, $2) as sid', [
          membershipId,
          reason,
        ]),
      );
    expect((await revoke(a.organizationId, mA)).rows.map((r) => r.sid)).toEqual([sA]);
    expect((await revoke(a.organizationId, mB)).rows).toEqual([]);
    expect(await code(() => revoke(null, mA))).toBe('42501');
    expect(await code(() => revoke(a.organizationId, mA, 'Bad Reason'))).toBe('23514');
    const live = await admin.query<{ n: number }>(
      'select count(*)::int as n from identity.sessions where membership_id = $1 and revoked_at is null',
      [mB],
    );
    expect(live.rows[0]?.n).toBe(1);
  });
});
