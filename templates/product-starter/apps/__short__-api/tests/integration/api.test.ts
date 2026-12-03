import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { productPeerIssuer, type AccessContext } from '@suntek/contracts';
import { LocalEs256Signer } from '@suntek/key-signer';
import { connectRedis, type Redis } from '@suntek/redis-kit';
import { ASSERTION_HEADER, mintAssertion } from '@suntek/service-assertion';
import { withTenant } from '@suntek/tenant-db';
import { upsertBranchRef } from '@__PRODUCT_KEY__/__short__-db';
import { createTestDatabase, type TestDatabase } from '@__PRODUCT_KEY__/__short__-db/testing';
import { loadConfig } from '../../src/config.js';
import { createRuntime, type Runtime } from '../../src/runtime.js';
import { UmbrellaStub } from '../support/umbrella-stub.js';

/**
 * __short__-api against real PostgreSQL 18 (`__short___app`, RLS), real Valkey (`__short__` ACL user: replay cache, L2
 * caches, event stream) and real ES256 assertions. Umbrella's internal endpoints are a contract stub
 * that verifies the product's peer assertions like umbrella-api does.
 */
const KEY = '__PRODUCT_KEY__';
const GATEWAY = 'http://gateway.test';
const UMBRELLA_CALLER = 'urn:suntek:umbrella';
const REDIS_URL = process.env.__SHORT___REDIS_URL ?? 'redis://__short__:__short__valkeypw1234@127.0.0.1:__VALKEY_PORT__/0';
const EVENTS_URL =
  process.env.__SHORT___EVENTS_REDIS_URL ?? 'redis://events:__short__eventspw1234@127.0.0.1:__VALKEY_PORT__/0';

let t: TestDatabase;
let stub: UmbrellaStub;
let runtime: Runtime;
let events: Redis;
let gateway: LocalEs256Signer;
let umbrellaCaller: LocalEs256Signer;
let stranger: LocalEs256Signer;

const orgA = randomUUID();
const orgB = randomUUID();
const orgReadOnly = randomUUID();
const orgSuspended = randomUUID();

interface Member {
  org: string;
  sid: string;
  membershipId: string;
  version: number;
}

function member(org: string, version = 1, permissions: AccessContext['permissions'] = []): Member {
  const m = { org, sid: randomUUID(), membershipId: randomUUID(), version };
  stub.access.set(`${org}:${m.sid}`, {
    organizationId: org,
    membershipId: m.membershipId,
    membershipVersion: version,
    isOwner: false,
    isAdmin: false,
    catalogId: null,
    roles: [],
    permissions,
  });
  return m;
}

async function gatewayAssertion(
  m: Member,
  path: string,
  opts: { method?: string; signer?: LocalEs256Signer; issuer?: string; body?: string } = {},
): Promise<string> {
  return mintAssertion(opts.signer ?? gateway, {
    issuer: opts.issuer ?? GATEWAY,
    audience: `${KEY}-api`,
    subject: `sub_${m.membershipId.replace(/-/g, '')}`,
    method: opts.method ?? 'GET',
    path,
    body: opts.body,
    sid: m.sid,
    organizationId: m.org,
    membershipVersion: m.version,
  });
}

async function get(path: string, assertion?: string, headers: Record<string, string> = {}) {
  return runtime.app.inject({
    method: 'GET',
    url: path,
    headers: { ...(assertion ? { [ASSERTION_HEADER]: assertion } : {}), ...headers },
  });
}

beforeAll(async () => {
  t = await createTestDatabase();
  gateway = (await LocalEs256Signer.generate('gw-test')).signer;
  umbrellaCaller = (await LocalEs256Signer.generate('umb-test')).signer;
  stranger = (await LocalEs256Signer.generate('gw-test')).signer;
  const peer = await LocalEs256Signer.generate('__short__-peer');
  const lease = (await LocalEs256Signer.generate('lease-test')).signer;
  stub = new UmbrellaStub({
    productKey: KEY,
    peerIssuer: productPeerIssuer(KEY),
    peerJwks: { keys: [await peer.signer.publicJwk()] as never },
    leaseSigner: lease,
    leaseIssuer: 'urn:suntek:umbrella',
  });
  stub.leases.set(orgReadOnly, { state: 'read_only', access: 'read' });
  stub.leases.set(orgSuspended, { state: 'suspended', access: 'none' });
  await stub.start();
  const jwks = async (s: LocalEs256Signer) => JSON.stringify({ keys: [await s.publicJwk()] });
  const config = loadConfig({
    APP_ENV: 'test',
    LOG_LEVEL: 'silent',
    __SHORT___API_DB_URL: t.url('__short___app'),
    __SHORT___REDIS_URL: REDIS_URL,
    GATEWAY_ISSUER: GATEWAY,
    GATEWAY_JWKS_JSON: await jwks(gateway),
    UMBRELLA_CALLER_ISSUER: UMBRELLA_CALLER,
    UMBRELLA_CALLER_JWKS_JSON: await jwks(umbrellaCaller),
    UMBRELLA_INTERNAL_URL: stub.url,
    __SHORT___PEER_KEY_PEM: peer.pkcs8Pem,
    __SHORT___PEER_KID: '__short__-peer',
    UMBRELLA_LEASE_JWKS_JSON: await jwks(lease),
  });
  runtime = await createRuntime(config);
  events = await connectRedis({ url: EVENTS_URL, name: '__short__-test-events' });

  const worker = t.db('__short___worker');
  for (const [org, keys] of [
    [orgA, ['a-one', 'a-two', 'a-three']],
    [orgB, ['b-one']],
  ] as const) {
    for (const key of keys) {
      await withTenant(worker, org, (trx) =>
        upsertBranchRef(trx, {
          organizationId: org,
          branchId: randomUUID(),
          branchKey: key,
          status: 'active',
          version: 1,
          changedAt: new Date().toISOString(),
        }),
      );
    }
  }
});

afterAll(async () => {
  await runtime.close();
  events.disconnect();
  await stub.stop();
  await t.drop();
});

describe('health', () => {
  it('serves liveness and readiness without an assertion', async () => {
    expect((await get('/health')).statusCode).toBe(200);
    expect((await get('/health/ready')).statusCode).toBe(200);
  });

  it('serves /_umbrella/health only to Umbrella, with a strict PII-free body', async () => {
    const path = '/_umbrella/health';
    const ok = await get(
      path,
      await mintAssertion(umbrellaCaller, {
        issuer: UMBRELLA_CALLER,
        audience: `${KEY}-api`,
        subject: 'workload:umbrella-api',
        method: 'GET',
        path,
        body: undefined,
      }),
    );
    expect(ok.statusCode).toBe(200);
    const body = ok.json<Record<string, unknown>>();
    expect(body).toMatchObject({ schemaVersion: 1, productKey: KEY, status: 'ok' });
    expect(body.checks).toEqual([
      { name: 'database', status: 'ok' },
      { name: 'valkey', status: 'ok' },
    ]);
    const m = member(orgA);
    const viaGateway = await get(path, await gatewayAssertion(m, path));
    expect(viaGateway.statusCode).toBe(403);
    expect((await get(path)).statusCode).toBe(401);
  });
});

describe('gateway trust', () => {
  it('rejects missing, foreign-key, replayed and mis-bound assertions', async () => {
    const m = member(orgA);
    const path = '/v1/me/access';
    expect((await get(path)).json()).toMatchObject({
      error: { code: 'UNAUTHORIZED', details: { reason: 'missing' } },
    });
    const forged = await get(path, await gatewayAssertion(m, path, { signer: stranger }));
    expect(forged.statusCode).toBe(401);
    const once = await gatewayAssertion(m, path);
    expect((await get(path, once)).statusCode).toBe(200);
    expect((await get(path, once)).json()).toMatchObject({
      error: { details: { reason: 'replayed' } },
    });
    const otherPath = await get('/v1/branches', await gatewayAssertion(m, path));
    expect(otherPath.json()).toMatchObject({ error: { details: { reason: 'binding' } } });
    const wrongIssuer = await get(
      path,
      await gatewayAssertion(m, path, { signer: umbrellaCaller, issuer: UMBRELLA_CALLER }),
    );
    expect(wrongIssuer.statusCode).toBe(403);
  });

  it('never trusts client X-Auth-* headers: identity comes only from the assertion', async () => {
    const m = member(orgA, 1, [{ key: 'records.read', branchIds: null }]);
    const forgedOnly = await get('/v1/me/access', undefined, {
      'x-auth-org-id': orgB,
      'x-auth-sub': 'admin',
      'x-auth-permissions': 'records.approve',
    });
    expect(forgedOnly.statusCode).toBe(401);
    const res = await get('/v1/branches', await gatewayAssertion(m, '/v1/branches'), {
      'x-auth-org-id': orgB,
    });
    expect(res.statusCode).toBe(200);
    const keys = res.json<{ items: { branchKey: string }[] }>().items.map((b) => b.branchKey);
    expect(keys.every((k) => k.startsWith('a-'))).toBe(true);
  });

  it('requires a member session: an assertion without organization or sid is refused', async () => {
    const path = '/v1/me/access';
    const bare = await mintAssertion(gateway, {
      issuer: GATEWAY,
      audience: `${KEY}-api`,
      subject: 'sub_without_org_000',
      method: 'GET',
      path,
      body: undefined,
    });
    expect((await get(path, bare)).json()).toMatchObject({
      error: { code: 'UNAUTHORIZED', message: 'Member context required' },
    });
  });
});

describe('entitlements and access', () => {
  it('returns the member access context resolved from Umbrella', async () => {
    const m = member(orgA, 3, [{ key: 'records.read', branchIds: null }]);
    const res = await get('/v1/me/access', await gatewayAssertion(m, '/v1/me/access'));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      membershipVersion: 3,
      isOwner: false,
      isAdmin: false,
      permissions: [{ key: 'records.read', branchIds: null }],
    });
  });

  it('lets read-only subscriptions read and refuses suspended products', async () => {
    const ro = member(orgReadOnly);
    expect(
      (await get('/v1/me/access', await gatewayAssertion(ro, '/v1/me/access'))).statusCode,
    ).toBe(200);
    const susp = member(orgSuspended);
    const res = await get('/v1/me/access', await gatewayAssertion(susp, '/v1/me/access'));
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: { code: 'PRODUCT_SUSPENDED' } });
  });

  it('fails closed when Umbrella is unreachable and nothing is cached', async () => {
    const org = randomUUID();
    const m = member(org);
    stub.down = true;
    try {
      const res = await get('/v1/me/access', await gatewayAssertion(m, '/v1/me/access'));
      expect(res.statusCode).toBe(503);
      expect(res.json<{ error: { retryable: boolean } }>().error.retryable).toBe(true);
    } finally {
      stub.down = false;
    }
  });

  it('a member_changed event revokes a cached answer on the next request', async () => {
    const m = member(orgA, 5, [{ key: 'records.read', branchIds: null }]);
    expect(
      (await get('/v1/me/access', await gatewayAssertion(m, '/v1/me/access'))).statusCode,
    ).toBe(200);
    // Umbrella bumps the version (role revoked) and announces it on the stream.
    stub.access.set(`${orgA}:${m.sid}`, 'VERSION_CONFLICT');
    await events.xadd(
      'stream:umbrella-events',
      '*',
      'event_id',
      randomUUID(),
      'type',
      'organization.member_changed.v1',
      'payload',
      JSON.stringify({
        organizationId: orgA,
        membershipId: m.membershipId,
        change: 'roles_changed',
        status: 'active',
        membershipVersion: 6,
        correlationId: null,
        changedAt: new Date().toISOString(),
      }),
    );
    await expect
      .poll(
        async () =>
          (await get('/v1/me/access', await gatewayAssertion(m, '/v1/me/access'))).statusCode,
        { timeout: 10_000, interval: 200 },
      )
      .toBe(401);
  });
});

describe('tenant data', () => {
  it('lists only the caller organization branches, with keyset pagination', async () => {
    const m = member(orgA);
    const first = await get(
      '/v1/branches?limit=2',
      await gatewayAssertion(m, '/v1/branches?limit=2'),
    );
    expect(first.statusCode).toBe(200);
    const p1 = first.json<{ items: { branchKey: string }[]; nextCursor: string | null }>();
    expect(p1.items).toHaveLength(2);
    expect(p1.nextCursor).not.toBeNull();
    const next = `/v1/branches?limit=2&cursor=${p1.nextCursor ?? ''}`;
    const p2 = (await get(next, await gatewayAssertion(m, next))).json<{
      items: { branchKey: string }[];
      nextCursor: string | null;
    }>();
    expect(p2.items).toHaveLength(1);
    expect(p2.nextCursor).toBeNull();
    const all = [...p1.items, ...p2.items].map((b) => b.branchKey).sort();
    expect(all).toEqual(['a-one', 'a-three', 'a-two']);

    const b = member(orgB);
    const other = (await get('/v1/branches', await gatewayAssertion(b, '/v1/branches'))).json<{
      items: { branchKey: string }[];
    }>();
    expect(other.items.map((x) => x.branchKey)).toEqual(['b-one']);
  });

  it('rejects malformed cursors and unknown query fields', async () => {
    const m = member(orgA);
    const bad = '/v1/branches?cursor=bm90LWEtdXVpZA';
    expect((await get(bad, await gatewayAssertion(m, bad))).statusCode).toBe(400);
    const extra = '/v1/branches?organizationId=x';
    expect((await get(extra, await gatewayAssertion(m, extra))).statusCode).toBe(400);
  });

  it('serves 404 in the error envelope only after the assertion is verified', async () => {
    const m = member(orgA);
    expect((await get('/v1/nope')).statusCode).toBe(401);
    const res = await get('/v1/nope', await gatewayAssertion(m, '/v1/nope'));
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({
      error: { code: 'NOT_FOUND' },
      requestId: expect.any(String),
    });
  });
});
