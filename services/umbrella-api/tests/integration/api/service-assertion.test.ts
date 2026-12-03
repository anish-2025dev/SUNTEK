import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JwtVerifier, LocalEs256Signer, buildJwks } from '@suntek/key-signer';
import { connectRedis, createRedis, ReplayCache, type Redis } from '@suntek/redis-kit';
import { ASSERTION_HEADER, AssertionVerifier, mintAssertion } from '@suntek/service-assertion';
import {
  createPlatformAdmin,
  createTestDatabase,
  type TestDatabase,
} from '@suntek/umbrella-db/testing';
import { buildApp } from '../../../src/app.js';

const ISSUER = 'https://identity.suntek.test';
const GW = 'https://gateway.suntek.test';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379/0';

let tdb: TestDatabase;
let admin: pg.Client;
let redis: Redis;
let userSigner: LocalEs256Signer;
let gwSigner: LocalEs256Signer;
let app: FastifyInstance;
let op: Awaited<ReturnType<typeof createPlatformAdmin>>;

async function build(replayRedis: Redis): Promise<FastifyInstance> {
  const control = tdb.db('umbrella_control_svc', 5);
  const a = await buildApp({
    config: { LOG_LEVEL: 'silent', TRUST_PROXY: false, APP_ENV: 'test' },
    dbs: { control, tenant: tdb.db('umbrella_tenant_svc', 2) },
    adminAuth: {
      verifier: new JwtVerifier(await buildJwks([userSigner])),
      issuer: ISSUER,
      audience: 'umbrella-console',
    },
    serviceAssertions: new AssertionVerifier({
      verifier: new JwtVerifier(await buildJwks([gwSigner])),
      issuers: [GW],
      audience: 'umbrella-api',
      replay: new ReplayCache(replayRedis, 'umbrella'),
    }),
  });
  await a.ready();
  return a;
}

beforeAll(async () => {
  tdb = await createTestDatabase();
  admin = await tdb.admin();
  redis = await connectRedis({ url: REDIS_URL, name: 'umbrella-assert-test' });
  userSigner = (await LocalEs256Signer.generate('user-1')).signer;
  gwSigner = (await LocalEs256Signer.generate('gw-1')).signer;
  op = await createPlatformAdmin(admin, 'super_admin');
  app = await build(redis);
});
afterAll(async () => {
  await app.close();
  await admin.end();
  await tdb.drop();
  redis.disconnect();
});

function bearer(sid = op.sid) {
  return userSigner.sign(
    { sid, adm: op.adminId },
    {
      issuer: ISSUER,
      audience: 'umbrella-console',
      subject: op.issuerSubject,
      ttlSeconds: 300,
      jwtId: randomUUID(),
    },
  );
}

function assertion(
  method: string,
  path: string,
  body?: string,
  sid = op.sid,
  audience = 'umbrella-api',
) {
  return mintAssertion(gwSigner, {
    issuer: GW,
    audience,
    subject: op.issuerSubject,
    method,
    path,
    body,
    sid,
    extra: { adm: op.adminId },
  });
}

async function call(
  method: 'GET' | 'POST',
  url: string,
  opts: { assertion?: string; body?: string; sid?: string } = {},
) {
  const headers: Record<string, string> = { authorization: `Bearer ${await bearer(opts.sid)}` };
  if (opts.assertion !== undefined) headers[ASSERTION_HEADER] = opts.assertion;
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    headers['idempotency-key'] = `k_${randomBytes(8).toString('hex')}`;
  }
  return app.inject({
    method,
    url,
    headers,
    ...(opts.body === undefined ? {} : { payload: opts.body }),
  });
}

describe('umbrella-api requires gateway assertions', () => {
  it('accepts a valid single-use assertion and rejects its replay', async () => {
    const a = await assertion('GET', '/v1/admin/products?limit=5');
    expect((await call('GET', '/v1/admin/products?limit=5', { assertion: a })).statusCode).toBe(
      200,
    );
    const replay = await call('GET', '/v1/admin/products?limit=5', { assertion: a });
    expect(replay.statusCode).toBe(401);
    expect(replay.json().error.details).toEqual({ reason: 'replayed' });
  });

  it('rejects a missing assertion even with a valid bearer token', async () => {
    const r = await call('GET', '/v1/admin/products');
    expect(r.statusCode).toBe(401);
    expect(r.json().error.details).toEqual({ reason: 'missing' });
  });

  it('binds to the exact body bytes: same JSON with different bytes or a tampered body is rejected', async () => {
    const body = `{"productKey":"p-${randomBytes(3).toString('hex')}","displayName":"X Product","integrationMode":"standalone"}`;
    const ok = await call('POST', '/v1/admin/products', {
      body,
      assertion: await assertion('POST', '/v1/admin/products', body),
    });
    expect(ok.statusCode).toBe(201);
    const spaced = body.replace(':', ': ');
    const reformatted = await call('POST', '/v1/admin/products', {
      body: spaced,
      assertion: await assertion('POST', '/v1/admin/products', body),
    });
    expect(reformatted.json().error.details).toEqual({ reason: 'binding' });
    const tampered = await call('POST', '/v1/admin/products', {
      body: body.replace('X Product', 'Y Product'),
      assertion: await assertion('POST', '/v1/admin/products', body),
    });
    expect(tampered.statusCode).toBe(401);
  });

  it('rejects an assertion minted for another path, method or audience', async () => {
    for (const a of [
      await assertion('GET', '/v1/admin/audit-events'),
      await assertion('POST', '/v1/admin/products'),
      await assertion('GET', '/v1/admin/products', undefined, op.sid, 'healthos-api'),
    ]) {
      expect((await call('GET', '/v1/admin/products', { assertion: a })).statusCode).toBe(401);
    }
  });

  it('rejects an assertion for a different session than the bearer token', async () => {
    const other = await createPlatformAdmin(admin, 'super_admin');
    const a = await assertion('GET', '/v1/admin/products', undefined, other.sid);
    const r = await call('GET', '/v1/admin/products', { assertion: a });
    expect(r.statusCode).toBe(401);
    expect(r.json().error.message).toBe('Service assertion does not match the session');
  });

  it('rejects an assertion signed by a key that is not the gateway', async () => {
    const rogue = (await LocalEs256Signer.generate('gw-1')).signer;
    const a = await mintAssertion(rogue, {
      issuer: GW,
      audience: 'umbrella-api',
      subject: op.issuerSubject,
      method: 'GET',
      path: '/v1/admin/products',
      body: undefined,
      sid: op.sid,
    });
    expect((await call('GET', '/v1/admin/products', { assertion: a })).statusCode).toBe(401);
  });

  it('keeps health and readiness reachable without an assertion', async () => {
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/ready' })).statusCode).toBe(200);
  });

  it('fails closed with 503 when the replay store is unreachable', async () => {
    const dead = createRedis({ url: 'redis://127.0.0.1:1/0', name: 'dead' });
    const broken = await build(dead);
    try {
      const a = await assertion('GET', '/v1/admin/products');
      const r = await broken.inject({
        method: 'GET',
        url: '/v1/admin/products',
        headers: { authorization: `Bearer ${await bearer()}`, [ASSERTION_HEADER]: a },
      });
      expect(r.statusCode).toBe(503);
    } finally {
      await broken.close();
      dead.disconnect();
    }
  });
});
