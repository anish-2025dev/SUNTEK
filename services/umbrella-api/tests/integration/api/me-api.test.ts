import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JwtVerifier, LocalEs256Signer, buildJwks } from '@suntek/key-signer';
import { MemoryObjectStore } from '@suntek/object-store';
import { connectRedis, ReplayCache, type Redis } from '@suntek/redis-kit';
import { ASSERTION_HEADER, AssertionVerifier, mintAssertion } from '@suntek/service-assertion';
import {
  createIdentity,
  createMembership,
  createOrg,
  createProduct,
  createSubscription,
  createTestDatabase,
  type TestDatabase,
} from '@suntek/umbrella-db/testing';
import { buildApp } from '../../../src/app.js';

const GW = 'https://gateway.suntek.test';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379/0';

let tdb: TestDatabase;
let admin: pg.Client;
let redis: Redis;
let gw: LocalEs256Signer;
let app: FastifyInstance;
const store = new MemoryObjectStore();

interface Member {
  orgId: string;
  identityId: string;
  membershipId: string;
  subject: string;
  sid: string;
  version: number;
}

beforeAll(async () => {
  tdb = await createTestDatabase();
  admin = await tdb.admin();
  redis = await connectRedis({ url: REDIS_URL, name: 'umbrella-me-test' });
  gw = (await LocalEs256Signer.generate('gw-1')).signer;
  app = await buildApp({
    config: { LOG_LEVEL: 'silent', TRUST_PROXY: false, APP_ENV: 'test' },
    dbs: { control: tdb.db('umbrella_control_svc', 5), tenant: tdb.db('umbrella_tenant_svc', 10) },
    serviceAssertions: new AssertionVerifier({
      trusted: [{ issuer: GW, verifier: new JwtVerifier(await buildJwks([gw])) }],
      audience: 'umbrella-api',
      replay: new ReplayCache(redis, 'umbrella'),
    }),
    objectStore: store,
  });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await admin.end();
  await tdb.drop();
  redis.disconnect();
});

async function count(sql: string, params: unknown[] = []): Promise<number> {
  const r = await admin.query<{ n: string }>(`select count(*)::text as n from (${sql}) x`, params);
  return Number(r.rows[0]?.n);
}

async function memberOf(orgId: string, owner = true): Promise<Member> {
  const identityId = await createIdentity(admin);
  const membershipId = await createMembership(admin, orgId, identityId, owner);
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
    version: 1,
  };
}

async function newOrg() {
  return (await createOrg(admin)).organizationId;
}

/** Exactly what the gateway forwards for a shell token (routes-table `/v1/me/`). */
async function call(
  m: Member,
  method: 'GET' | 'POST',
  url: string,
  opts: {
    body?: unknown;
    mfa?: boolean;
    orgId?: string;
    version?: number;
    sid?: string;
    subject?: string;
    omitOrg?: boolean;
  } = {},
) {
  const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  const token = await mintAssertion(gw, {
    issuer: GW,
    audience: 'umbrella-api',
    subject: opts.subject ?? m.subject,
    method,
    path: url,
    body: payload,
    sid: opts.sid ?? m.sid,
    ...(opts.omitOrg ? {} : { organizationId: opts.orgId ?? m.orgId }),
    membershipVersion: opts.version ?? m.version,
    extra: { mfa: opts.mfa ?? true },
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

async function publishedAgreement(productId: string, text: string, version = 1) {
  const body = Buffer.from(text);
  const sha = createHash('sha256').update(body).digest('hex');
  const key = `agreements/${productId}/terms/${sha}`;
  await store.put({ key, body, contentType: 'text/markdown', sha256Hex: sha });
  const creator = await createIdentity(admin);
  const r = await admin.query<{ agreement_id: string }>(
    `insert into umbrella.product_agreements (product_id, agreement_key, version, status, title, content_type, immutable_object_key, body_sha256, published_at, created_by)
     values ($1, 'terms', $2, 'published', 'Terms of Service', 'text/markdown', $3, $4, now(), $5) returning agreement_id`,
    [productId, version, key, Buffer.from(sha, 'hex'), creator],
  );
  return { agreementId: r.rows[0]!.agreement_id, sha };
}

describe('member guard (gateway assertion + RLS re-check)', () => {
  it('accepts a live session and rejects every mismatch with 401', async () => {
    const orgId = await newOrg();
    const m = await memberOf(orgId);
    const other = await memberOf(await newOrg());
    expect((await call(m, 'GET', '/v1/me/workspace')).statusCode).toBe(200);

    const bad = [
      await call(m, 'GET', '/v1/me/workspace', { version: 2 }),
      await call(m, 'GET', '/v1/me/workspace', { omitOrg: true }),
      // Cross-tenant: a valid session of org A claiming org B.
      await call(m, 'GET', '/v1/me/workspace', { orgId: other.orgId }),
      await call(m, 'GET', '/v1/me/workspace', { sid: other.sid }),
      await call(m, 'GET', '/v1/me/workspace', { subject: other.subject }),
      await call(m, 'GET', '/v1/me/workspace', { sid: randomUUID() }),
    ];
    for (const r of bad) {
      expect(r.statusCode).toBe(401);
      expect(r.json().error.code).toBe('UNAUTHORIZED');
    }
    const none = await app.inject({ method: 'GET', url: '/v1/me/workspace' });
    expect(none.statusCode).toBe(401);
  });

  it('rejects revoked sessions, inactive memberships and bumped membership versions', async () => {
    const orgId = await newOrg();
    await memberOf(orgId); // keeps an active owner so the others can be demoted
    const revoked = await memberOf(orgId);
    await admin.query('update identity.sessions set revoked_at = now() where sid = $1', [
      revoked.sid,
    ]);
    expect((await call(revoked, 'GET', '/v1/me/workspace')).statusCode).toBe(401);

    const suspended = await memberOf(orgId);
    await admin.query(
      `update umbrella.organization_memberships set status = 'suspended' where membership_id = $1`,
      [suspended.membershipId],
    );
    expect((await call(suspended, 'GET', '/v1/me/workspace')).statusCode).toBe(401);

    const bumped = await memberOf(orgId);
    await admin.query(
      `update umbrella.organization_memberships set membership_version = 2 where membership_id = $1`,
      [bumped.membershipId],
    );
    expect((await call(bumped, 'GET', '/v1/me/workspace')).statusCode).toBe(401);
    expect((await call(bumped, 'GET', '/v1/me/workspace', { version: 2 })).statusCode).toBe(200);
  });

  it('answers 403 ORGANIZATION_SUSPENDED for a suspended organization', async () => {
    const orgId = await newOrg();
    const m = await memberOf(orgId);
    await admin.query(
      `update umbrella.organizations set status = 'suspended' where organization_id = $1`,
      [orgId],
    );
    const r = await call(m, 'GET', '/v1/me/agreements');
    expect(r.statusCode).toBe(403);
    expect(r.json().error.code).toBe('ORGANIZATION_SUSPENDED');
  });
});

describe('workspace', () => {
  it('lists subscribed first-party products with access, pinned manifest and agreement gate', async () => {
    const orgId = await newOrg();
    const m = await memberOf(orgId);
    const hrs = await createProduct(admin);
    const standalone = await createProduct(admin);
    await admin.query(
      `update umbrella.products set integration_mode = 'standalone', manifest_url = null where product_id = $1`,
      [standalone.productId],
    );
    await createSubscription(admin, orgId, hrs, 'active');
    await createSubscription(admin, orgId, standalone, 'active');
    const manifest = {
      schemaVersion: 1,
      productKey: hrs.productKey,
      version: '1.0.0',
      displayName: 'HRS',
      basePath: `/${hrs.productKey}/`,
      entry: 'assets/app.js',
      integrity: `sha384-${randomBytes(48).toString('base64')}`,
      navigation: [{ path: '', label: 'Home' }],
      minShellVersion: '0.1.0',
    };
    const creator = await createIdentity(admin);
    const mf = await admin.query<{ manifest_id: string }>(
      `insert into umbrella.product_manifests (product_id, manifest, manifest_sha256, created_by)
       values ($1, $2, $3, $4) returning manifest_id`,
      [hrs.productId, JSON.stringify(manifest), randomBytes(32), creator],
    );
    await admin.query(
      'update umbrella.products set active_manifest_id = $1 where product_id = $2',
      [mf.rows[0]!.manifest_id, hrs.productId],
    );

    const before = await call(m, 'GET', '/v1/me/workspace');
    expect(before.statusCode).toBe(200);
    const ws = before.json();
    expect(ws.member).toMatchObject({
      membershipId: m.membershipId,
      isOwner: true,
      isAdmin: false,
      mfa: true,
    });
    expect(ws.products).toHaveLength(1);
    expect(ws.products[0]).toMatchObject({
      productKey: hrs.productKey,
      access: 'full',
      agreementPending: false,
      manifest,
    });

    await publishedAgreement(hrs.productId, '# Terms');
    const gated = (await call(m, 'GET', '/v1/me/workspace')).json();
    expect(gated.products[0]).toMatchObject({ access: 'read', agreementPending: true });
    expect(gated.pendingAgreementCount).toBe(1);
  });
});

describe('agreement sign-off (plan B4/B5)', () => {
  async function setup() {
    const orgId = await newOrg();
    const owner = await memberOf(orgId, true);
    const staff = await memberOf(orgId, false);
    const product = await createProduct(admin);
    await createSubscription(admin, orgId, product, 'active');
    const agreement = await publishedAgreement(product.productId, `# Terms ${randomUUID()}`);
    return { orgId, owner, staff, product, ...agreement };
  }

  it('lists and serves the published text to any member, verified against its hash', async () => {
    const s = await setup();
    const list = await call(s.staff, 'GET', '/v1/me/agreements');
    expect(list.json().items).toEqual([
      expect.objectContaining({ agreementId: s.agreementId, bodySha256: s.sha, acceptedAt: null }),
    ]);
    const content = await call(s.staff, 'GET', `/v1/me/agreements/${s.agreementId}/content`);
    expect(content.statusCode).toBe(200);
    expect(content.json().bodySha256).toBe(s.sha);
  });

  it('only an owner in an MFA session can accept, and only the exact published bytes', async () => {
    const s = await setup();
    const url = `/v1/me/agreements/${s.agreementId}/accept`;
    const staff = await call(s.staff, 'POST', url, { body: { acceptedSha256: s.sha } });
    expect(staff.statusCode).toBe(403);
    const noMfa = await call(s.owner, 'POST', url, { body: { acceptedSha256: s.sha }, mfa: false });
    expect(noMfa.statusCode).toBe(403);
    expect(noMfa.json().error.details).toEqual({ reason: 'mfa_required' });
    const wrong = await call(s.owner, 'POST', url, { body: { acceptedSha256: 'a'.repeat(64) } });
    expect(wrong.statusCode).toBe(409);
    expect(
      await count('select 1 from umbrella.agreement_acceptances where organization_id = $1', [
        s.orgId,
      ]),
    ).toBe(0);

    const ok = await call(s.owner, 'POST', url, { body: { acceptedSha256: s.sha } });
    expect(ok.statusCode).toBe(201);
    expect(
      await count(
        `select 1 from umbrella.audit_events where organization_id = $1 and action_key = 'agreement.accepted' and actor_kind = 'member' and actor_identity_id = $2`,
        [s.orgId, s.owner.identityId],
      ),
    ).toBe(1);
    expect(
      await count(
        `select 1 from umbrella.outbox_events where event_type = 'agreement.accepted.v1' and payload->>'organizationId' = $1`,
        [s.orgId],
      ),
    ).toBe(1);
    const again = await call(s.owner, 'POST', url, { body: { acceptedSha256: s.sha } });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(ok.json());

    const ws = (await call(s.staff, 'GET', '/v1/me/workspace')).json();
    expect(ws.products[0]).toMatchObject({ access: 'full', agreementPending: false });
  });

  it('parallel acceptances by two owners record exactly one acceptance and one event', async () => {
    const s = await setup();
    const second = await memberOf(s.orgId, true);
    const url = `/v1/me/agreements/${s.agreementId}/accept`;
    const results = await Promise.all(
      [s.owner, second, s.owner, second, s.owner, second].map((m) =>
        call(m, 'POST', url, { body: { acceptedSha256: s.sha } }),
      ),
    );
    const codes = results.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 201)).toHaveLength(1);
    expect(codes.filter((c) => c === 200)).toHaveLength(5);
    expect(
      await count('select 1 from umbrella.agreement_acceptances where organization_id = $1', [
        s.orgId,
      ]),
    ).toBe(1);
    expect(
      await count(
        `select 1 from umbrella.outbox_events where event_type = 'agreement.accepted.v1' and payload->>'organizationId' = $1`,
        [s.orgId],
      ),
    ).toBe(1);
  });

  it('isolates tenants: another organization cannot see, read or accept the agreement', async () => {
    const s = await setup();
    const outsider = await memberOf(await newOrg());
    expect((await call(outsider, 'GET', '/v1/me/agreements')).json().items).toEqual([]);
    const read = await call(outsider, 'GET', `/v1/me/agreements/${s.agreementId}/content`);
    expect(read.statusCode).toBe(404);
    const accept = await call(outsider, 'POST', `/v1/me/agreements/${s.agreementId}/accept`, {
      body: { acceptedSha256: s.sha },
    });
    expect(accept.statusCode).toBe(404);
    expect(
      await count('select 1 from umbrella.agreement_acceptances where organization_id = $1', [
        outsider.orgId,
      ]),
    ).toBe(0);
  });

  it('refuses a retired version but keeps serving one the organization accepted', async () => {
    const s = await setup();
    const url = (id: string) => `/v1/me/agreements/${id}`;
    await call(s.owner, 'POST', `${url(s.agreementId)}/accept`, {
      body: { acceptedSha256: s.sha },
    });
    const other = await setup();
    await admin.query(
      `update umbrella.product_agreements set status = 'retired' where agreement_id = $1`,
      [s.agreementId],
    );
    await admin.query(
      `update umbrella.product_agreements set status = 'retired' where agreement_id = $1`,
      [other.agreementId],
    );
    expect((await call(s.staff, 'GET', `${url(s.agreementId)}/content`)).statusCode).toBe(200);
    expect((await call(other.staff, 'GET', `${url(other.agreementId)}/content`)).statusCode).toBe(
      404,
    );
    const late = await call(other.owner, 'POST', `${url(other.agreementId)}/accept`, {
      body: { acceptedSha256: other.sha },
    });
    expect(late.statusCode).toBe(409);
  });
});
