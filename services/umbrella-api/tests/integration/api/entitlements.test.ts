import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { entitlementLeaseClaims, LEASE_TYPE } from '@suntek/contracts';
import { JwtVerifier, LocalEs256Signer, buildJwks } from '@suntek/key-signer';
import { connectRedis, ReplayCache, type Redis } from '@suntek/redis-kit';
import { ASSERTION_HEADER, AssertionVerifier, mintAssertion } from '@suntek/service-assertion';
import {
  createIdentity,
  createOrg,
  createProduct,
  createSubscription,
  createTestDatabase,
  type TestDatabase,
} from '@suntek/umbrella-db/testing';
import { captureRawBody, createServiceApp } from '@suntek/http-kit';
import { buildApp } from '../../../src/app.js';
import { requireServiceAssertions } from '../../../src/http/service-assertion.js';

const GW = 'https://gateway.suntek.test';
const LEASE_ISS = 'urn:suntek:umbrella';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379/0';
const RESOLVE = '/_internal/v1/entitlements/resolve';

let tdb: TestDatabase;
let admin: pg.Client;
let redis: Redis;
let app: FastifyInstance;
let gw: LocalEs256Signer;
let lease: LocalEs256Signer;
let leaseVerifier: JwtVerifier;
const signers: Record<string, LocalEs256Signer> = {};
let hrs: { productId: string; productKey: string; planId: string };
let opr: { productId: string; productKey: string; planId: string };

const peerIssuer = (key: string) => `urn:suntek:service:${key}`;

beforeAll(async () => {
  tdb = await createTestDatabase();
  admin = await tdb.admin();
  redis = await connectRedis({ url: REDIS_URL, name: 'umbrella-ent-test' });
  gw = (await LocalEs256Signer.generate('gw-1')).signer;
  lease = (await LocalEs256Signer.generate('lease-1')).signer;
  leaseVerifier = new JwtVerifier(await buildJwks([lease]));
  const suffix = randomBytes(3).toString('hex');
  hrs = await createProduct(admin, `hrs-${suffix}`);
  opr = await createProduct(admin, `opr-${suffix}`);
  for (const p of [hrs, opr])
    signers[p.productKey] = (await LocalEs256Signer.generate(`${p.productKey}-1`)).signer;
  const trusted = [
    { issuer: GW, verifier: new JwtVerifier(await buildJwks([gw])) },
    ...(await Promise.all(
      [hrs, opr].map(async (p) => ({
        issuer: peerIssuer(p.productKey),
        verifier: new JwtVerifier(await buildJwks([signers[p.productKey]!])),
      })),
    )),
  ];
  app = await buildApp({
    config: { LOG_LEVEL: 'silent', TRUST_PROXY: false, APP_ENV: 'test' },
    dbs: { control: tdb.db('umbrella_control_svc', 5), tenant: tdb.db('umbrella_tenant_svc', 2) },
    serviceAssertions: new AssertionVerifier({
      trusted,
      audience: 'umbrella-api',
      replay: new ReplayCache(redis, 'umbrella'),
    }),
    lease: { signer: lease, issuer: LEASE_ISS, ttlSeconds: 300 },
    peers: new Map([hrs, opr].map((p) => [peerIssuer(p.productKey), p.productKey])),
  });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await admin.end();
  await tdb.drop();
  redis.disconnect();
});

async function resolve(
  callerKey: string,
  body: Record<string, unknown>,
  opts: { signer?: LocalEs256Signer; issuer?: string; path?: string; method?: 'POST' | 'GET' } = {},
) {
  const payload = JSON.stringify(body);
  const path = opts.path ?? RESOLVE;
  const method = opts.method ?? 'POST';
  const token = await mintAssertion(opts.signer ?? signers[callerKey]!, {
    issuer: opts.issuer ?? peerIssuer(callerKey),
    audience: 'umbrella-api',
    subject: `workload:${callerKey}`,
    method,
    path,
    body: method === 'GET' ? '' : payload,
  });
  return app.inject({
    method,
    url: path,
    headers: {
      [ASSERTION_HEADER]: token,
      ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
    },
    ...(method === 'GET' ? {} : { payload }),
  });
}

async function claimsOf(token: string, audience: string) {
  const r = await leaseVerifier.verify(token, { issuer: LEASE_ISS, audience, type: LEASE_TYPE });
  if (!r.ok) throw new Error(`lease invalid: ${r.reason}`);
  return entitlementLeaseClaims.parse(r.payload);
}

describe('internal entitlement resolve', () => {
  it('returns a signed lease for the calling product with state, plan, quotas and version', async () => {
    const org = await createOrg(admin);
    await createSubscription(admin, org.organizationId, hrs, 'active');
    const res = await resolve(hrs.productKey, {
      organizationId: org.organizationId,
      productKey: hrs.productKey,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ lease: string; expiresIn: number }>();
    expect(body.expiresIn).toBe(300);
    const claims = await claimsOf(body.lease, hrs.productKey);
    expect(claims).toMatchObject({
      org_id: org.organizationId,
      product_key: hrs.productKey,
      state: 'active',
      access: 'full',
      plan_key: 'standard',
      quotas: { api_calls: 100 },
      sub_version: '1',
      legal_hold: false,
      maintenance: false,
    });
  });

  it('maps states, missing subscriptions, maintenance and product status to access', async () => {
    const cases: [string | null, string][] = [
      ['trial', 'full'],
      ['read_only', 'read'],
      ['suspended', 'none'],
      [null, 'none'],
    ];
    for (const [state, access] of cases) {
      const org = await createOrg(admin);
      if (state) await createSubscription(admin, org.organizationId, hrs, state);
      const res = await resolve(hrs.productKey, {
        organizationId: org.organizationId,
        productKey: hrs.productKey,
      });
      const claims = await claimsOf(res.json<{ lease: string }>().lease, hrs.productKey);
      expect([state, claims.access]).toEqual([state, access]);
      if (!state) expect(claims).toMatchObject({ state: 'none', sub_version: '0', plan_key: null });
    }
    const org = await createOrg(admin);
    await createSubscription(admin, org.organizationId, hrs, 'active');
    await admin.query(`update umbrella.products set status = 'maintenance' where product_id = $1`, [
      hrs.productId,
    ]);
    try {
      const res = await resolve(hrs.productKey, {
        organizationId: org.organizationId,
        productKey: hrs.productKey,
      });
      const claims = await claimsOf(res.json<{ lease: string }>().lease, hrs.productKey);
      expect(claims).toMatchObject({ access: 'read', maintenance: true });
    } finally {
      await admin.query(`update umbrella.products set status = 'active' where product_id = $1`, [
        hrs.productId,
      ]);
    }
  });

  it('isolates products: a peer cannot resolve another product (403)', async () => {
    const org = await createOrg(admin);
    await createSubscription(admin, org.organizationId, opr, 'active');
    const res = await resolve(hrs.productKey, {
      organizationId: org.organizationId,
      productKey: opr.productKey,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });

  it('refuses gateway assertions, forged issuers, missing assertions and replays', async () => {
    const org = await createOrg(admin);
    const body = { organizationId: org.organizationId, productKey: hrs.productKey };
    const viaGateway = await resolve(hrs.productKey, body, { signer: gw, issuer: GW });
    expect(viaGateway.statusCode).toBe(401);
    // A peer key claiming to be the gateway (or another peer) does not verify.
    const forged = await resolve(hrs.productKey, body, {
      signer: signers[hrs.productKey]!,
      issuer: GW,
    });
    expect(forged.statusCode).toBe(401);
    const asOpr = await resolve(hrs.productKey, body, { issuer: peerIssuer(opr.productKey) });
    expect(asOpr.statusCode).toBe(401);
    const none = await app.inject({ method: 'POST', url: RESOLVE, payload: body });
    expect(none.statusCode).toBe(401);

    const payload = JSON.stringify(body);
    const token = await mintAssertion(signers[hrs.productKey]!, {
      issuer: peerIssuer(hrs.productKey),
      audience: 'umbrella-api',
      subject: 'w',
      method: 'POST',
      path: RESOLVE,
      body: payload,
    });
    const send = () =>
      app.inject({
        method: 'POST',
        url: RESOLVE,
        headers: { [ASSERTION_HEADER]: token, 'content-type': 'application/json' },
        payload,
      });
    expect((await send()).statusCode).toBe(200);
    expect((await send()).json()).toMatchObject({
      error: { code: 'UNAUTHORIZED', details: { reason: 'replayed' } },
    });
  });

  it('confines peer assertions to internal routes and rejects unknown products and bad bodies', async () => {
    // A non-internal route behind the same hook: peers are refused before any handler runs.
    const probe = await createServiceApp({
      title: 't',
      version: '0',
      logLevel: 'silent',
      trustProxy: false,
    });
    captureRawBody(probe);
    requireServiceAssertions(
      probe,
      new AssertionVerifier({
        trusted: [
          {
            issuer: peerIssuer(hrs.productKey),
            verifier: new JwtVerifier(await buildJwks([signers[hrs.productKey]!])),
          },
        ],
        audience: 'umbrella-api',
        replay: new ReplayCache(redis, 'umbrella'),
      }),
      new Set([peerIssuer(hrs.productKey)]),
    );
    probe.get('/v1/things', () => ({ ok: true }));
    probe.get('/_internal/things', () => ({ ok: true }));
    const call = async (path: string) => {
      const token = await mintAssertion(signers[hrs.productKey]!, {
        issuer: peerIssuer(hrs.productKey),
        audience: 'umbrella-api',
        subject: 'w',
        method: 'GET',
        path,
        body: '',
      });
      return probe.inject({ method: 'GET', url: path, headers: { [ASSERTION_HEADER]: token } });
    };
    expect((await call('/v1/things')).statusCode).toBe(403);
    expect((await call('/_internal/things')).statusCode).toBe(200);
    await probe.close();
    const unknown = await resolve(hrs.productKey, {
      organizationId: randomUUID(),
      productKey: hrs.productKey,
    });
    expect(unknown.statusCode).toBe(200);
    await admin.query(
      `update umbrella.products set product_key = product_key || '-x' where product_id = $1`,
      [opr.productId],
    );
    try {
      const missing = await resolve(opr.productKey, {
        organizationId: randomUUID(),
        productKey: opr.productKey,
      });
      expect(missing.statusCode).toBe(404);
    } finally {
      await admin.query(`update umbrella.products set product_key = $2 where product_id = $1`, [
        opr.productId,
        opr.productKey,
      ]);
    }
    const bad = await resolve(hrs.productKey, {
      organizationId: 'nope',
      productKey: hrs.productKey,
    });
    expect(bad.statusCode).toBe(400);
  });

  it('publishes the lease verification keys without an assertion', async () => {
    const res = await app.inject({ method: 'GET', url: '/_internal/v1/entitlements/jwks.json' });
    expect(res.statusCode).toBe(200);
    const jwks = res.json<{ keys: { kid: string; d?: string }[] }>();
    expect(jwks.keys.map((k) => k.kid)).toEqual(['lease-1']);
    expect(jwks.keys[0]?.d).toBeUndefined();
  });
});

describe('lease gates: organization status and pending agreements (plan B5/B6)', () => {
  async function claimsFor(orgId: string) {
    const res = await resolve(opr.productKey, {
      organizationId: orgId,
      productKey: opr.productKey,
    });
    expect(res.statusCode).toBe(200);
    return claimsOf(res.json<{ lease: string }>().lease, opr.productKey);
  }

  it('a suspended organization gets access none with org_active false', async () => {
    const org = await createOrg(admin);
    await createSubscription(admin, org.organizationId, opr, 'active');
    expect(await claimsFor(org.organizationId)).toMatchObject({ access: 'full', org_active: true });
    await admin.query(
      `update umbrella.organizations set status = 'suspended' where organization_id = $1`,
      [org.organizationId],
    );
    expect(await claimsFor(org.organizationId)).toMatchObject({
      access: 'none',
      org_active: false,
      state: 'active',
    });
  });

  it('a published, unaccepted agreement caps access at read until the org accepts it', async () => {
    const org = await createOrg(admin);
    await createSubscription(admin, org.organizationId, opr, 'active');
    const creator = await createIdentity(admin);
    const insert = (status: 'draft' | 'published', version: number) =>
      admin.query<{ agreement_id: string }>(
        `insert into umbrella.product_agreements (product_id, agreement_key, version, status, immutable_object_key, body_sha256, published_at, created_by)
         values ($1, $2, $3, $4::umbrella.agreement_status, 'agreements/x', $5, $7::timestamptz, $6)
         returning agreement_id`,
        [
          opr.productId,
          `gate-${randomBytes(3).toString('hex')}`,
          version,
          status,
          randomBytes(32),
          creator,
          status === 'published' ? new Date() : null,
        ],
      );
    await insert('draft', 1); // drafts never gate access
    expect(await claimsFor(org.organizationId)).toMatchObject({ agreement_pending: false });
    const published = (await insert('published', 1)).rows[0]!.agreement_id;
    expect(await claimsFor(org.organizationId)).toMatchObject({
      access: 'read',
      agreement_pending: true,
    });
    await admin.query(
      `insert into umbrella.agreement_acceptances (organization_id, product_id, agreement_id, accepted_by, accepted_as, accepted_sha256)
       values ($1, $2, $3, $4, 'owner', $5)`,
      [org.organizationId, opr.productId, published, creator, randomBytes(32)],
    );
    expect(await claimsFor(org.organizationId)).toMatchObject({
      access: 'full',
      agreement_pending: false,
    });
  });
});
