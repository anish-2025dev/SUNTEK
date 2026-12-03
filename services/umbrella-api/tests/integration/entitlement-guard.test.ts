import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EntitlementGuard, HttpLeaseSource } from '@suntek/entitlement-guard';
import { JwtVerifier, LocalEs256Signer, buildJwks } from '@suntek/key-signer';
import { connectRedis, ReplayCache, StreamTail, TtlCache, type Redis } from '@suntek/redis-kit';
import { AssertionVerifier } from '@suntek/service-assertion';
import {
  createOrg,
  createProduct,
  createSubscription,
  createTestDatabase,
  type TestDatabase,
} from '@suntek/umbrella-db/testing';
import { buildApp } from '../../src/app.js';

/**
 * Sprint 3 exit gate (plan §5): a product runtime's guard against a real umbrella-api, real
 * PostgreSQL and real Valkey. While Valkey is down, high-risk mutations fail closed and reads /
 * low-risk writes continue on the last verified lease within the grace.
 */
const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379/0';
const LEASE_ISS = 'urn:suntek:umbrella';

let tdb: TestDatabase;
let admin: pg.Client;
let apiRedis: Redis;
let guardRedis: Redis;
let tailRedis: Redis;
let app: FastifyInstance;
let baseUrl: string;
let product: Awaited<ReturnType<typeof createProduct>>;
let peerSigner: LocalEs256Signer;
let leaseVerifier: JwtVerifier;
let stream: string;
let clock = Date.now();

beforeAll(async () => {
  tdb = await createTestDatabase();
  admin = await tdb.admin();
  apiRedis = await connectRedis({ url: REDIS_URL, name: 'ent-gate-api' });
  guardRedis = await connectRedis({ url: REDIS_URL, name: 'ent-gate-guard' });
  tailRedis = await connectRedis({
    url: REDIS_URL,
    name: 'ent-gate-tail',
    commandTimeoutMs: 5_000,
  });
  product = await createProduct(admin, `gate-${randomBytes(3).toString('hex')}`);
  peerSigner = (await LocalEs256Signer.generate('peer-1')).signer;
  const lease = (await LocalEs256Signer.generate('lease-1')).signer;
  leaseVerifier = new JwtVerifier(await buildJwks([lease]));
  const peerIssuer = `urn:suntek:service:${product.productKey}`;
  app = await buildApp({
    config: { LOG_LEVEL: 'silent', TRUST_PROXY: false, APP_ENV: 'test' },
    dbs: { control: tdb.db('umbrella_control_svc', 5), tenant: tdb.db('umbrella_tenant_svc', 2) },
    serviceAssertions: new AssertionVerifier({
      trusted: [{ issuer: peerIssuer, verifier: new JwtVerifier(await buildJwks([peerSigner])) }],
      audience: 'umbrella-api',
      replay: new ReplayCache(apiRedis, 'umbrella'),
    }),
    lease: { signer: lease, issuer: LEASE_ISS, ttlSeconds: 300 },
    peers: new Map([[peerIssuer, product.productKey]]),
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  baseUrl = `http://127.0.0.1:${String((app.server.address() as AddressInfo).port)}`;
  stream = `stream:umbrella-gate-${randomBytes(4).toString('hex')}`;
});
afterAll(async () => {
  await app.close();
  apiRedis.disconnect();
  guardRedis.disconnect();
  tailRedis.disconnect();
  await admin.end();
  await tdb.drop();
});

function makeGuard(cacheRedis: Redis = guardRedis) {
  return new EntitlementGuard({
    productKey: product.productKey,
    source: new HttpLeaseSource({
      baseUrl,
      productKey: product.productKey,
      issuer: `urn:suntek:service:${product.productKey}`,
      signer: peerSigner,
      subject: 'workload:gate-test',
    }),
    verifier: leaseVerifier,
    leaseIssuer: LEASE_ISS,
    // Valkey keys of the product plane's own namespace (here the umbrella test user's `ent:*`).
    l2: new TtlCache(cacheRedis, `ent:${product.productKey}:`),
    now: () => clock,
    failureCooldownMs: 0,
  });
}

describe('entitlement guard against umbrella-api (exit gate)', () => {
  it('enforces fresh state, and a suspension reaches the guard within one stream read', async () => {
    const org = await createOrg(admin);
    await createSubscription(admin, org.organizationId, product, 'active');
    const guard = makeGuard();
    expect(await guard.check(org.organizationId, 'high')).toEqual({ allowed: true, mode: 'fresh' });

    const tail = new StreamTail(tailRedis, stream, { blockMs: 100 });
    await tail.poll(() => undefined); // position at the end ($)
    await admin.query(
      `update umbrella.subscriptions set state = 'suspended', version = version + 1 where organization_id = $1`,
      [org.organizationId],
    );
    await tailRedis.xadd(
      stream,
      '*',
      'event_id',
      '0193b7f0-6c1e-7c1a-9d1e-2b4f5a6c7d8e',
      'type',
      'subscription.state_changed.v1',
      'payload',
      JSON.stringify({
        organizationId: org.organizationId,
        productKey: product.productKey,
        toState: 'suspended',
      }),
    );
    const events: Record<string, string>[] = [];
    await tail.poll((e) => events.push(e.fields));
    for (const fields of events) await guard.handleEvent(fields);
    expect(await guard.check(org.organizationId, 'read')).toMatchObject({
      allowed: false,
      code: 'PRODUCT_SUSPENDED',
    });
  });

  it('Valkey down: high fails closed (503), read and low continue within the grace', async () => {
    const org = await createOrg(admin);
    await createSubscription(admin, org.organizationId, product, 'active');
    const cacheRedis = await connectRedis({ url: REDIS_URL, name: 'ent-gate-cache' });
    const guard = makeGuard(cacheRedis);
    expect((await guard.check(org.organizationId, 'high')).allowed).toBe(true);

    // Outage: umbrella's replay store and the product's L2 both lose Valkey.
    apiRedis.disconnect();
    cacheRedis.disconnect();
    clock += 60_000;
    await expect(guard.enforce(org.organizationId, 'high')).rejects.toMatchObject({
      code: 'ENTITLEMENT_UNAVAILABLE',
      status: 503,
    });
    expect(await guard.check(org.organizationId, 'low')).toEqual({ allowed: true, mode: 'grace' });
    expect(await guard.check(org.organizationId, 'read')).toEqual({ allowed: true, mode: 'grace' });
    // Umbrella itself refuses: assertions cannot be replay-checked without Valkey.
    const fresh = makeGuard(cacheRedis);
    expect(await fresh.check(org.organizationId, 'read')).toMatchObject({
      allowed: false,
      mode: 'unavailable',
    });
    expect(await fresh.purgeAllowed(org.organizationId)).toBe(false);

    // After 24 h without Umbrella: read-only lock.
    clock += 24 * 60 * 60 * 1000;
    expect(await guard.check(org.organizationId, 'read')).toEqual({
      allowed: true,
      mode: 'locked',
    });
    expect(await guard.check(org.organizationId, 'low')).toMatchObject({
      allowed: false,
      mode: 'locked',
    });

    // Recovery.
    await apiRedis.connect();
    expect(await guard.check(org.organizationId, 'high')).toEqual({ allowed: true, mode: 'fresh' });
  });
});
