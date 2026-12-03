import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JwtVerifier, LocalEs256Signer, buildJwks } from '@suntek/key-signer';
import { connectRedis, ReplayCache, type Redis } from '@suntek/redis-kit';
import { ASSERTION_HEADER, AssertionVerifier, mintAssertion } from '@suntek/service-assertion';
import {
  createIdentity,
  createMembership,
  createOrg,
  createPlatformAdmin,
  createProduct,
  createSubscription,
  createTestDatabase,
  type TestDatabase,
} from '@suntek/umbrella-db/testing';
import { buildApp } from '../../../src/app.js';
import { createTestApp, newKey, type TestApp } from '../support/app.js';

const GW = 'https://gateway.suntek.test';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379/0';
const peerIssuer = (key: string) => `urn:suntek:service:${key}`;

let tdb: TestDatabase;
let admin: pg.Client;
let redis: Redis;
let gw: LocalEs256Signer;
let op: TestApp;
let opToken: string;
let app: FastifyInstance;
const signers: Record<string, LocalEs256Signer> = {};
let hrs: { productId: string; productKey: string; planId: string };
let opr: { productId: string; productKey: string; planId: string };

const catalog = (productKey: string, extraRole = true) => ({
  schemaVersion: 1,
  productKey,
  permissions: [
    { key: 'employees.read', description: 'Read employees' },
    { key: 'employees.manage', description: 'Manage employees' },
    { key: 'payroll.manage', description: 'Prepare payroll' },
    { key: 'payroll.approve', description: 'Approve payroll', ownerOnly: true },
    { key: 'self.attendance', description: 'Own attendance' },
  ],
  roles: [
    {
      key: 'hr_manager',
      displayName: 'HR manager',
      permissions: ['employees.read', 'employees.manage'],
    },
    {
      key: 'payroll_manager',
      displayName: 'Payroll manager',
      permissions: ['employees.read', 'payroll.manage'],
      mfaRequired: true,
    },
    {
      key: 'payroll_approver',
      displayName: 'Payroll approver',
      permissions: ['payroll.approve'],
      ownerOnly: true,
    },
    { key: 'employee', displayName: 'Employee', permissions: ['self.attendance'] },
    ...(extraRole
      ? [{ key: 'viewer', displayName: 'Viewer', permissions: ['employees.read'] }]
      : []),
  ],
});

interface Member {
  orgId: string;
  identityId: string;
  membershipId: string;
  subject: string;
  sid: string;
}

beforeAll(async () => {
  tdb = await createTestDatabase();
  admin = await tdb.admin();
  redis = await connectRedis({ url: REDIS_URL, name: 'umbrella-access-test' });
  gw = (await LocalEs256Signer.generate('gw-1')).signer;
  hrs = await createProduct(admin);
  opr = await createProduct(admin);
  for (const p of [hrs, opr]) {
    signers[p.productKey] = (await LocalEs256Signer.generate(`${p.productKey}-1`)).signer;
  }
  op = await createTestApp(tdb);
  opToken = await op.token(await createPlatformAdmin(admin, 'super_admin'));
  app = await buildApp({
    config: { LOG_LEVEL: 'silent', TRUST_PROXY: false, APP_ENV: 'test' },
    dbs: { control: tdb.db('umbrella_control_svc', 5), tenant: tdb.db('umbrella_tenant_svc', 10) },
    serviceAssertions: new AssertionVerifier({
      trusted: [
        { issuer: GW, verifier: new JwtVerifier(await buildJwks([gw])) },
        ...(await Promise.all(
          [hrs, opr].map(async (p) => ({
            issuer: peerIssuer(p.productKey),
            verifier: new JwtVerifier(await buildJwks([signers[p.productKey]!])),
          })),
        )),
      ],
      audience: 'umbrella-api',
      replay: new ReplayCache(redis, 'umbrella'),
    }),
    peers: new Map([hrs, opr].map((p) => [peerIssuer(p.productKey), p.productKey])),
    secrets: op.secrets,
  });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await op.close();
  await admin.end();
  await tdb.drop();
  redis.disconnect();
});

async function activateCatalog(
  product: { productKey: string },
  body = catalog(product.productKey),
) {
  const up = await op.call('POST', `/v1/admin/products/${product.productKey}/access-catalogs`, {
    token: opToken,
    key: newKey(),
    body: { catalog: body },
  });
  expect([200, 201]).toContain(up.statusCode);
  const catalogId = up.json<{ catalogId: string }>().catalogId;
  const p = await op.call('GET', `/v1/admin/products/${product.productKey}`, { token: opToken });
  const version = p.json<{ version: number }>().version;
  const act = await op.call(
    'POST',
    `/v1/admin/products/${product.productKey}/access-catalogs/${catalogId}/activate`,
    { token: opToken, key: newKey(), body: { expectedVersion: version } },
  );
  expect(act.statusCode).toBe(200);
  return catalogId;
}

async function memberOf(
  orgId: string,
  opts: { owner?: boolean; admin?: boolean; password?: boolean } = {},
): Promise<Member> {
  const identityId = await createIdentity(admin);
  if (opts.password ?? true) {
    await admin.query(`update identity.identities set password_hash = 'x' where identity_id = $1`, [
      identityId,
    ]);
  }
  const membershipId = await createMembership(admin, orgId, identityId, opts.owner ?? false);
  if (opts.admin) {
    await admin.query(
      'update umbrella.organization_memberships set is_admin = true where membership_id = $1',
      [membershipId],
    );
  }
  const i = await admin.query<{ issuer_subject: string }>(
    'select issuer_subject from identity.identities where identity_id = $1',
    [identityId],
  );
  const s = await admin.query<{ sid: string }>(
    `insert into identity.sessions (identity_id, organization_id, membership_id, token_family_id, refresh_token_hash, expires_at)
     values ($1, $2, $3, $4, $5, now() + interval '1 day') returning sid`,
    [identityId, orgId, membershipId, randomUUID(), randomBytes(32)],
  );
  return {
    orgId,
    identityId,
    membershipId,
    subject: i.rows[0]!.issuer_subject,
    sid: s.rows[0]!.sid,
  };
}

async function version(membershipId: string): Promise<number> {
  const r = await admin.query<{ v: string }>(
    'select membership_version as v from umbrella.organization_memberships where membership_id = $1',
    [membershipId],
  );
  return Number(r.rows[0]!.v);
}

async function subscribedOrg(products = [hrs], state = 'active') {
  const org = await createOrg(admin);
  for (const p of products) await createSubscription(admin, org.organizationId, p, state);
  return org;
}

/** Exactly what the gateway forwards for a shell token (`/v1/me/`). */
async function asMember(
  m: Member,
  method: 'GET' | 'POST' | 'PATCH',
  url: string,
  opts: { body?: unknown; mfa?: boolean; key?: string | null } = {},
) {
  const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  const token = await mintAssertion(gw, {
    issuer: GW,
    audience: 'umbrella-api',
    subject: m.subject,
    method,
    path: url,
    body: payload,
    sid: m.sid,
    organizationId: m.orgId,
    membershipVersion: await version(m.membershipId),
    extra: { mfa: opts.mfa ?? true },
  });
  const headers: Record<string, string> = { [ASSERTION_HEADER]: token };
  if (payload !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET' && opts.key !== null) headers['idempotency-key'] = opts.key ?? newKey();
  return app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload }) });
}

/** A product runtime calling an internal route with its own peer assertion. */
async function asPeer(
  productKey: string,
  method: 'GET' | 'POST',
  url: string,
  body?: unknown,
  issuer?: string,
) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const token = await mintAssertion(issuer === GW ? gw : signers[productKey]!, {
    issuer: issuer ?? peerIssuer(productKey),
    audience: 'umbrella-api',
    subject: productKey,
    method,
    path: url,
    body: payload,
  });
  return app.inject({
    method,
    url,
    headers: {
      [ASSERTION_HEADER]: token,
      ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(payload === undefined ? {} : { payload }),
  });
}

async function resolve(productKey: string, m: Member, v?: number) {
  return asPeer(productKey, 'POST', '/_internal/v1/access/resolve', {
    organizationId: m.orgId,
    subject: m.subject,
    sid: m.sid,
    membershipVersion: v ?? (await version(m.membershipId)),
  });
}

async function roleId(orgId: string, productId: string, key: string): Promise<string> {
  const r = await admin.query<{ role_id: string }>(
    'select role_id from umbrella.roles where organization_id = $1 and product_id = $2 and role_key = $3',
    [orgId, productId, key],
  );
  return r.rows[0]!.role_id;
}

interface Ctx {
  permissions: { key: string; branchIds: string[] | null }[];
  roles: { key: string; branchId: string | null }[];
  isOwner: boolean;
  isAdmin: boolean;
}

describe('access catalogs (operator)', () => {
  it('stores catalogs append-only, rejects mismatches and registers namespaced permissions on activation', async () => {
    const p = await createProduct(admin);
    const url = `/v1/admin/products/${p.productKey}/access-catalogs`;
    const first = await op.call('POST', url, {
      token: opToken,
      key: newKey(),
      body: { catalog: catalog(p.productKey) },
    });
    expect(first.statusCode).toBe(201);
    const again = await op.call('POST', url, {
      token: opToken,
      key: newKey(),
      body: { catalog: catalog(p.productKey) },
    });
    expect(again.statusCode).toBe(200);
    expect(again.json<{ catalogId: string }>().catalogId).toBe(
      first.json<{ catalogId: string }>().catalogId,
    );
    const wrong = await op.call('POST', url, {
      token: opToken,
      key: newKey(),
      body: { catalog: catalog(hrs.productKey) },
    });
    expect(wrong.statusCode).toBe(400);
    const invalid = await op.call('POST', url, {
      token: opToken,
      key: newKey(),
      body: {
        catalog: {
          ...catalog(p.productKey),
          roles: [{ key: 'x_y', displayName: 'Xy', permissions: ['payroll.approve'] }],
        },
      },
    });
    expect(invalid.statusCode).toBe(400);
    const id = first.json<{ catalogId: string }>().catalogId;
    const stale = await op.call('POST', `${url}/${id}/activate`, {
      token: opToken,
      key: newKey(),
      body: { expectedVersion: 999 },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json<{ error: { code: string } }>().error.code).toBe('VERSION_CONFLICT');
    await activateCatalog(p);
    const perms = await admin.query<{ permission_key: string; owner_only: boolean }>(
      'select permission_key, owner_only from umbrella.permissions where product_id = $1 order by 1',
      [p.productId],
    );
    expect(perms.rows.map((r) => r.permission_key)).toContain(`${p.productKey}:payroll.approve`);
    expect(perms.rows.find((r) => r.permission_key.endsWith(':payroll.approve'))?.owner_only).toBe(
      true,
    );
    const list = await op.call('GET', url, { token: opToken });
    expect(
      list.json<{ items: { active: boolean }[] }>().items.filter((i) => i.active),
    ).toHaveLength(1);
    const outbox = await admin.query<{ n: number }>(
      `select count(*)::int as n from umbrella.outbox_events where event_type = 'product.access_catalog_activated.v1' and aggregate_id = $1`,
      [p.productId],
    );
    expect(outbox.rows[0]!.n).toBe(1);
  });
});

describe('access resolve (peer)', () => {
  beforeAll(async () => {
    await activateCatalog(hrs);
  });

  it('gives owners everything, admins everything but owner-only, members their scoped grants', async () => {
    const org = await subscribedOrg();
    const owner = await memberOf(org.organizationId, { owner: true });
    const adminM = await memberOf(org.organizationId, { admin: true });
    const plain = await memberOf(org.organizationId);
    const o = (await resolve(hrs.productKey, owner)).json<Ctx>();
    expect(o.permissions.map((p) => p.key)).toContain('payroll.approve');
    expect(o.permissions.every((p) => p.branchIds === null)).toBe(true);
    const a = (await resolve(hrs.productKey, adminM)).json<Ctx>();
    expect(a.isAdmin).toBe(true);
    expect(a.permissions.map((p) => p.key)).not.toContain('payroll.approve');
    expect(a.permissions.map((p) => p.key)).toContain('payroll.manage');
    const p0 = (await resolve(hrs.productKey, plain)).json<Ctx>();
    expect(p0.permissions).toEqual([]);

    // Branch-scoped HR manager + org-wide viewer: employees.read is org-wide, employees.manage per branch.
    const hr = await roleId(org.organizationId, hrs.productId, 'hr_manager');
    const viewer = await roleId(org.organizationId, hrs.productId, 'viewer');
    await admin.query(
      `insert into umbrella.membership_roles (organization_id, product_id, membership_id, role_id, branch_id) values ($1, $2, $3, $4, $5), ($1, $2, $3, $6, null)`,
      [org.organizationId, hrs.productId, plain.membershipId, hr, org.branchId, viewer],
    );
    const p1 = (await resolve(hrs.productKey, plain)).json<Ctx>();
    expect(p1.permissions).toEqual([
      { key: 'employees.manage', branchIds: [org.branchId] },
      { key: 'employees.read', branchIds: null },
    ]);
  });

  it('drops expired grants, retired roles and owner-only roles held by non-owners', async () => {
    const org = await subscribedOrg();
    const m = await memberOf(org.organizationId);
    await resolve(hrs.productKey, m); // materializes the roles
    const viewer = await roleId(org.organizationId, hrs.productId, 'viewer');
    const approver = await roleId(org.organizationId, hrs.productId, 'payroll_approver');
    await admin.query(
      `insert into umbrella.membership_roles (organization_id, product_id, membership_id, role_id, expires_at) values ($1, $2, $3, $4, now() - interval '1 minute')`,
      [org.organizationId, hrs.productId, m.membershipId, viewer],
    );
    await admin.query(
      `insert into umbrella.membership_roles (organization_id, product_id, membership_id, role_id) values ($1, $2, $3, $4)`,
      [org.organizationId, hrs.productId, m.membershipId, approver],
    );
    expect((await resolve(hrs.productKey, m)).json<Ctx>().permissions).toEqual([]);
  });

  it('retires roles a newer catalog drops, so their grants stop counting', async () => {
    const p = await createProduct(admin);
    await activateCatalog(p);
    const org = await subscribedOrg([p]);
    const adminM = await memberOf(org.organizationId, { admin: true });
    const target = await memberOf(org.organizationId);
    const roles = async () =>
      (await asMember(adminM, 'GET', `/v1/me/org/roles?productKey=${p.productKey}`)).json<{
        items: { roleId: string; roleKey: string }[];
      }>().items;
    const viewer = (await roles()).find((r) => r.roleKey === 'viewer')!.roleId;
    const granted = await asMember(
      adminM,
      'POST',
      `/v1/me/org/members/${target.membershipId}/roles`,
      {
        body: { expectedVersion: 1, roleId: viewer, branchId: null },
      },
    );
    expect(granted.statusCode).toBe(201);
    await activateCatalog(p, catalog(p.productKey, false));
    expect((await roles()).map((r) => r.roleKey)).not.toContain('viewer');
    const detail = (
      await asMember(adminM, 'GET', `/v1/me/org/members/${target.membershipId}`)
    ).json<{
      grants: { roleKey: string; retired: boolean }[];
    }>();
    expect(detail.grants).toEqual([expect.objectContaining({ roleKey: 'viewer', retired: true })]);
    // Re-granting a retired role is refused.
    const again = await asMember(
      adminM,
      'POST',
      `/v1/me/org/members/${target.membershipId}/roles`,
      {
        body: { expectedVersion: 2, roleId: viewer, branchId: org.branchId },
      },
    );
    expect(again.statusCode).toBe(409);
  });

  it('rejects stale versions with the current version, foreign subjects, the gateway and unknown peers', async () => {
    const org = await subscribedOrg();
    const m = await memberOf(org.organizationId);
    const other = await memberOf((await subscribedOrg()).organizationId);
    const stale = await resolve(hrs.productKey, m, 7);
    expect(stale.statusCode).toBe(409);
    expect(
      stale.json<{ error: { details: { currentVersion: number } } }>().error.details.currentVersion,
    ).toBe(1);
    const foreign = await asPeer(hrs.productKey, 'POST', '/_internal/v1/access/resolve', {
      organizationId: m.orgId,
      subject: other.subject,
      sid: m.sid,
      membershipVersion: 1,
    });
    expect(foreign.statusCode).toBe(401);
    const crossOrg = await asPeer(hrs.productKey, 'POST', '/_internal/v1/access/resolve', {
      organizationId: other.orgId,
      subject: m.subject,
      sid: m.sid,
      membershipVersion: 1,
    });
    expect(crossOrg.statusCode).toBe(401);
    const viaGateway = await asPeer(
      hrs.productKey,
      'POST',
      '/_internal/v1/access/resolve',
      { organizationId: m.orgId, subject: m.subject, sid: m.sid, membershipVersion: 1 },
      GW,
    );
    expect(viaGateway.statusCode).toBe(401);
    await admin.query('update identity.sessions set revoked_at = now() where sid = $1', [m.sid]);
    expect((await resolve(hrs.productKey, m)).statusCode).toBe(401);
  });
});

describe('organization administration (/v1/me/org)', () => {
  beforeAll(async () => {
    await activateCatalog(hrs).catch(() => undefined);
  });

  it('requires an owner or admin in an MFA session', async () => {
    const org = await subscribedOrg();
    const plain = await memberOf(org.organizationId);
    const adminM = await memberOf(org.organizationId, { admin: true });
    const body = { branchKey: 'north', displayName: 'North' };
    expect((await asMember(plain, 'POST', '/v1/me/org/branches', { body })).statusCode).toBe(403);
    expect(
      (await asMember(adminM, 'POST', '/v1/me/org/branches', { body, mfa: false })).statusCode,
    ).toBe(403);
    expect(
      (await asMember(adminM, 'POST', '/v1/me/org/branches', { body, key: null })).statusCode,
    ).toBe(428);
    // Any member can read branch names.
    expect((await asMember(plain, 'GET', '/v1/me/org/branches')).statusCode).toBe(200);
  });

  it('lets owners and admins create and rotate the company sign-in code, per organization', async () => {
    const org = await subscribedOrg();
    const other = await subscribedOrg();
    const plain = await memberOf(org.organizationId);
    const adminM = await memberOf(org.organizationId, { admin: true });
    const otherAdmin = await memberOf(other.organizationId, { admin: true });
    expect((await asMember(plain, 'GET', '/v1/me/org/sign-in')).statusCode).toBe(403);
    expect(
      (await asMember(adminM, 'POST', '/v1/me/org/sign-in/login-code', { mfa: false })).statusCode,
    ).toBe(403);
    const before = await asMember(adminM, 'GET', '/v1/me/org/sign-in');
    expect(before.json()).toEqual({ loginCode: null });
    const key = `k_${randomUUID()}`;
    const first = await asMember(adminM, 'POST', '/v1/me/org/sign-in/login-code', { key });
    expect(first.statusCode).toBe(200);
    const code = first.json<{ loginCode: string }>().loginCode;
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    // Same key → same answer (no second rotation).
    const replay = await asMember(adminM, 'POST', '/v1/me/org/sign-in/login-code', { key });
    expect(replay.json<{ loginCode: string }>().loginCode).toBe(code);
    const rotated = await asMember(adminM, 'POST', '/v1/me/org/sign-in/login-code');
    expect(rotated.json<{ loginCode: string }>().loginCode).not.toBe(code);
    expect((await asMember(adminM, 'GET', '/v1/me/org/sign-in')).json()).toEqual(rotated.json());
    // The other organization is untouched.
    expect((await asMember(otherAdmin, 'GET', '/v1/me/org/sign-in')).json()).toEqual({
      loginCode: null,
    });
    const audit = await admin.query<{ n: number }>(
      `select count(*)::int as n from umbrella.audit_events where organization_id = $1 and action_key = 'organization.login_code_rotated'`,
      [org.organizationId],
    );
    expect(audit.rows[0]?.n).toBe(2);
  });

  it('creates and versions branches, publishes branch events and enforces transitions', async () => {
    const org = await subscribedOrg();
    const adminM = await memberOf(org.organizationId, { admin: true });
    const created = await asMember(adminM, 'POST', '/v1/me/org/branches', {
      body: { branchKey: 'north', displayName: 'North wing' },
    });
    expect(created.statusCode).toBe(201);
    const b = created.json<{ branchId: string; version: number }>();
    expect(b.version).toBe(1);
    const dup = await asMember(adminM, 'POST', '/v1/me/org/branches', {
      body: { branchKey: 'north', displayName: 'Again' },
    });
    expect(dup.statusCode).toBe(409);
    const url = `/v1/me/org/branches/${b.branchId}`;
    const closed = await asMember(adminM, 'PATCH', url, {
      body: { expectedVersion: 1, status: 'closed' },
    });
    expect(closed.statusCode).toBe(200);
    const stale = await asMember(adminM, 'PATCH', url, {
      body: { expectedVersion: 1, displayName: 'X wing' },
    });
    expect(stale.json<{ error: { code: string } }>().error.code).toBe('VERSION_CONFLICT');
    const reopen = await asMember(adminM, 'PATCH', url, {
      body: { expectedVersion: 2, status: 'active' },
    });
    expect(reopen.json<{ error: { code: string } }>().error.code).toBe('INVALID_TRANSITION');
    const events = await admin.query<{ v: string }>(
      `select aggregate_version::text as v from umbrella.outbox_events where event_type = 'organization.branch_changed.v1' and aggregate_id = $1 order by 1`,
      [b.branchId],
    );
    expect(events.rows.map((r) => r.v)).toEqual(['1', '2']);
    // Another org's admin cannot touch this branch.
    const intruder = await memberOf((await subscribedOrg()).organizationId, { admin: true });
    const foreign = await asMember(intruder, 'PATCH', url, {
      body: { expectedVersion: 2, displayName: 'Mine now' },
    });
    expect(foreign.statusCode).toBe(404);
  });

  it('provisions phone members with masked contacts and never stores the phone in clear text', async () => {
    const org = await subscribedOrg();
    const adminM = await memberOf(org.organizationId, { admin: true });
    const phone = '+919876543210';
    const r = await asMember(adminM, 'POST', '/v1/me/org/members/phone', {
      body: { phone, displayName: 'Asha Rao' },
    });
    expect(r.statusCode, r.body).toBe(201);
    const m = r.json<{
      membershipId: string;
      status: string;
      contact: string;
      displayName: string;
    }>();
    expect(m).toMatchObject({
      status: 'invited',
      contact: '+91••••••3210',
      displayName: 'Asha Rao',
    });
    const again = await asMember(adminM, 'POST', '/v1/me/org/members/phone', {
      body: { phone: '+91 98765 43210' },
    });
    expect(again.statusCode).toBe(409);
    expect(
      again.json<{ error: { details: { membershipId: string } } }>().error.details.membershipId,
    ).toBe(m.membershipId);
    const leaks = await admin.query<{ n: number }>(
      `select count(*)::int as n from umbrella.idempotency_records where response_body::text like '%9876543210%' or response_body::text like '%Asha%'`,
    );
    expect(leaks.rows[0]!.n).toBe(0);
    const list = await asMember(adminM, 'GET', '/v1/me/org/members?limit=1');
    const page = list.json<{ items: unknown[]; nextCursor: string | null }>();
    expect(page.items).toHaveLength(1);
    expect(page.nextCursor).not.toBeNull();
    const intruder = await memberOf((await subscribedOrg()).organizationId, { admin: true });
    expect(
      (await asMember(intruder, 'GET', `/v1/me/org/members/${m.membershipId}`)).statusCode,
    ).toBe(404);
  });

  it('enforces owner/admin rules and credential requirements', async () => {
    const org = await subscribedOrg();
    const owner = await memberOf(org.organizationId, { owner: true });
    const adminA = await memberOf(org.organizationId, { admin: true });
    const adminB = await memberOf(org.organizationId, { admin: true });
    const phoneOnly = await memberOf(org.organizationId, { password: false });
    const patch = (actor: Member, target: Member, body: object) =>
      asMember(actor, 'PATCH', `/v1/me/org/members/${target.membershipId}`, { body });
    expect(
      (await patch(adminA, adminB, { expectedVersion: 1, status: 'suspended' })).statusCode,
    ).toBe(403);
    expect(
      (await patch(adminA, owner, { expectedVersion: 1, status: 'suspended' })).statusCode,
    ).toBe(403);
    expect(
      (await patch(adminA, adminA, { expectedVersion: 1, status: 'suspended' })).statusCode,
    ).toBe(403);
    expect((await patch(adminA, phoneOnly, { expectedVersion: 1, isAdmin: true })).statusCode).toBe(
      403,
    );
    const noCreds = await patch(owner, phoneOnly, { expectedVersion: 1, isAdmin: true });
    expect(noCreds.statusCode).toBe(409);
    const demoted = await patch(owner, adminB, {
      expectedVersion: await version(adminB.membershipId),
      isAdmin: false,
    });
    expect(demoted.statusCode).toBe(200);
    // Stale versions are rejected only after authorization.
    const stale = await patch(owner, phoneOnly, { expectedVersion: 9, displayName: 'Ravi' });
    expect(stale.json<{ error: { code: string } }>().error.code).toBe('VERSION_CONFLICT');

    await asMember(owner, 'GET', `/v1/me/org/roles?productKey=${hrs.productKey}`);
    const grant = (actor: Member, target: Member, key: string, branchId: string | null = null) =>
      roleId(org.organizationId, hrs.productId, key).then(async (rid) =>
        asMember(actor, 'POST', `/v1/me/org/members/${target.membershipId}/roles`, {
          body: { expectedVersion: await version(target.membershipId), roleId: rid, branchId },
        }),
      );
    expect(
      (await grant(adminA, phoneOnly, 'payroll_manager')).json<{ error: { code: string } }>().error
        .code,
    ).toBe('CONFLICT');
    expect((await grant(owner, adminA, 'payroll_approver')).statusCode).toBe(403);
    // Owner-only roles go to owners, granted by an owner.
    expect((await grant(owner, owner, 'payroll_approver')).statusCode).toBe(201);
  });

  it('grants and revokes roles under version checks; parallel grants on one version → 201 + 409', async () => {
    const org = await subscribedOrg([hrs, opr]);
    const adminM = await memberOf(org.organizationId, { admin: true });
    const target = await memberOf(org.organizationId, { password: false });
    // Only subscribed products that define roles are offered (opr has no catalog).
    const products = await asMember(adminM, 'GET', '/v1/me/org/products');
    expect(
      products.json<{ items: { productKey: string }[] }>().items.map((p) => p.productKey),
    ).toEqual([hrs.productKey]);
    const roles = (
      await asMember(adminM, 'GET', `/v1/me/org/roles?productKey=${hrs.productKey}`)
    ).json<{
      items: { roleId: string; roleKey: string; mfaRequired: boolean }[];
    }>().items;
    expect(roles.map((r) => r.roleKey)).toEqual([
      'employee',
      'hr_manager',
      'payroll_approver',
      'payroll_manager',
      'viewer',
    ]);
    const hr = roles.find((r) => r.roleKey === 'hr_manager')!.roleId;
    const viewer = roles.find((r) => r.roleKey === 'viewer')!.roleId;
    const url = `/v1/me/org/members/${target.membershipId}/roles`;
    const [a, b] = await Promise.all([
      asMember(adminM, 'POST', url, {
        body: { expectedVersion: 1, roleId: hr, branchId: org.branchId },
      }),
      asMember(adminM, 'POST', url, {
        body: { expectedVersion: 1, roleId: viewer, branchId: null },
      }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 409]);
    expect(await version(target.membershipId)).toBe(2);
    const detail = (
      await asMember(adminM, 'GET', `/v1/me/org/members/${target.membershipId}`)
    ).json<{
      grants: { membershipRoleId: string }[];
      membershipVersion: number;
    }>();
    expect(detail.grants).toHaveLength(1);
    const dup = await asMember(adminM, 'POST', url, {
      body: {
        expectedVersion: 2,
        roleId: a.statusCode === 201 ? hr : viewer,
        branchId: a.statusCode === 201 ? org.branchId : null,
      },
    });
    expect(dup.statusCode).toBe(409);
    const revoke = await asMember(
      adminM,
      'POST',
      `${url}/${detail.grants[0]!.membershipRoleId}/revoke`,
      {
        body: { expectedVersion: 2 },
      },
    );
    expect(revoke.statusCode).toBe(200);
    expect(await version(target.membershipId)).toBe(3);
    const audit = await admin.query<{ n: number }>(
      `select count(*)::int as n from umbrella.audit_events where target_id = $1 and action_key in ('membership.role_granted', 'membership.role_revoked')`,
      [target.membershipId],
    );
    expect(audit.rows[0]!.n).toBe(2);
  });

  it('suspending a member revokes their sessions, so their next product request fails', async () => {
    const org = await subscribedOrg();
    const adminM = await memberOf(org.organizationId, { admin: true });
    const target = await memberOf(org.organizationId);
    expect((await resolve(hrs.productKey, target)).statusCode).toBe(200);
    const r = await asMember(adminM, 'PATCH', `/v1/me/org/members/${target.membershipId}`, {
      body: { expectedVersion: 1, status: 'suspended' },
    });
    expect(r.statusCode).toBe(200);
    const live = await admin.query<{ n: number }>(
      'select count(*)::int as n from identity.sessions where membership_id = $1 and revoked_at is null',
      [target.membershipId],
    );
    expect(live.rows[0]!.n).toBe(0);
    expect((await resolve(hrs.productKey, target)).statusCode).toBe(401);
    const ev = await admin.query<{ n: number }>(
      `select count(*)::int as n from umbrella.outbox_events where event_type in ('identity.sessions_revoked.v1', 'organization.member_changed.v1') and aggregate_id = $1`,
      [target.membershipId],
    );
    expect(ev.rows[0]!.n).toBe(2);
  });
});

describe('peer provisioning and branch listing (internal)', () => {
  beforeAll(async () => {
    await activateCatalog(hrs).catch(() => undefined);
  });

  it('provisions a self-service member once per correlation id and reuses an existing phone', async () => {
    const org = await subscribedOrg();
    const body = {
      organizationId: org.organizationId,
      correlationId: randomUUID(),
      phone: '+919812345678',
      roleKeys: ['employee'],
      branchId: org.branchId,
    };
    const first = await asPeer(hrs.productKey, 'POST', '/_internal/v1/members/provision', body);
    expect(first.statusCode).toBe(200);
    const r1 = first.json<{ membershipId: string; created: boolean; status: string }>();
    expect(r1).toMatchObject({ created: true, status: 'invited' });
    const retry = await asPeer(hrs.productKey, 'POST', '/_internal/v1/members/provision', body);
    expect(retry.json()).toEqual(r1);
    const other = await asPeer(hrs.productKey, 'POST', '/_internal/v1/members/provision', {
      ...body,
      correlationId: randomUUID(),
      roleKeys: ['viewer'],
    });
    expect(other.json<{ membershipId: string; created: boolean }>()).toMatchObject({
      membershipId: r1.membershipId,
      created: false,
    });
    const grants = await admin.query<{ n: number }>(
      'select count(*)::int as n from umbrella.membership_roles where membership_id = $1',
      [r1.membershipId],
    );
    expect(grants.rows[0]!.n).toBe(2);
    const event = await admin.query<{ payload: { correlationId: string } }>(
      `select payload from umbrella.outbox_events where event_type = 'organization.member_changed.v1' and aggregate_id = $1`,
      [r1.membershipId],
    );
    expect(event.rows[0]!.payload.correlationId).toBe(body.correlationId);
  });

  it('refuses privileged roles, unsubscribed organizations and read-only subscriptions', async () => {
    const org = await subscribedOrg();
    const base = { organizationId: org.organizationId, phone: '+919800000001', branchId: null };
    const mfa = await asPeer(hrs.productKey, 'POST', '/_internal/v1/members/provision', {
      ...base,
      correlationId: randomUUID(),
      roleKeys: ['payroll_manager'],
    });
    expect(mfa.statusCode).toBe(403);
    const notSubscribed = await asPeer(opr.productKey, 'POST', '/_internal/v1/members/provision', {
      ...base,
      correlationId: randomUUID(),
      roleKeys: ['employee'],
    });
    expect(notSubscribed.statusCode).toBe(404);
    const ro = await subscribedOrg([hrs], 'read_only');
    const readOnly = await asPeer(hrs.productKey, 'POST', '/_internal/v1/members/provision', {
      ...base,
      organizationId: ro.organizationId,
      correlationId: randomUUID(),
      roleKeys: ['employee'],
    });
    expect(readOnly.statusCode).toBe(403);
  });

  it('lists branches only for organizations subscribed to the calling product', async () => {
    const org = await subscribedOrg();
    const ok = await asPeer(
      hrs.productKey,
      'GET',
      `/_internal/v1/orgs/${org.organizationId}/branches`,
    );
    expect(ok.statusCode).toBe(200);
    expect(ok.json<{ items: { branchId: string }[] }>().items.map((b) => b.branchId)).toEqual([
      org.branchId,
    ]);
    const no = await asPeer(
      opr.productKey,
      'GET',
      `/_internal/v1/orgs/${org.organizationId}/branches`,
    );
    expect(no.statusCode).toBe(404);
  });
});
