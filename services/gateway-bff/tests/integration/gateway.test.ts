import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { JwtVerifier, LocalEs256Signer } from '@suntek/key-signer';
import { connectRedis, createRedis, RevocationStore, type Redis } from '@suntek/redis-kit';
import { AssertionVerifier, ASSERTION_HEADER } from '@suntek/service-assertion';
import { buildGateway, type GatewayDeps } from '../../src/app.js';
import { CircuitBreaker } from '../../src/circuit-breaker.js';
import { Upstream } from '../../src/proxy.js';
import { defaultRoutes, productRoutes } from '../../src/routes-table.js';

const ISSUER = 'https://identity.suntek.test';
const GW_ISSUER = 'https://gateway.suntek.test';
const ORIGIN = 'https://console.suntek.test';
const GATEWAY_URL = process.env.GATEWAY_REDIS_URL ?? 'redis://127.0.0.1:6379/0';
const IDENTITY_URL = process.env.IDENTITY_REDIS_URL ?? 'redis://127.0.0.1:6379/0';

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

let identityStub: FastifyInstance;
let umbrellaStub: FastifyInstance;
let identityBase: string;
let umbrellaBase: string;
const seen: Seen[] = [];
let userSigner: LocalEs256Signer;
let gwSigner: LocalEs256Signer;
let gwRedis: Redis;
let idRedis: Redis;
let slowMs = 0;

async function stub(record: boolean): Promise<FastifyInstance> {
  const app = Fastify({ forceCloseConnections: true });
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_r, body, done) => {
    done(null, body);
  });
  app.get('/.well-known/jwks.json', async () => ({ keys: [await userSigner.publicJwk()] }));
  app.post('/v1/identity/auth/login', (_req, reply) =>
    reply
      .header('set-cookie', ['__Host-suntek_id=abc; Path=/; HttpOnly; Secure; SameSite=Lax', 'b=2'])
      .header('connection', 'close')
      .send({ status: 'ok' }),
  );
  app.all('/*', async (req, reply) => {
    if (slowMs > 0) await new Promise((r) => setTimeout(r, slowMs));
    if (record) {
      seen.push({
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        body: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
      });
    }
    return reply.code(req.url.includes('boom') ? 502 : 200).send({ upstream: true });
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  return app;
}

function base(app: FastifyInstance): string {
  const addr = app.server.address();
  if (addr === null || typeof addr === 'string') throw new Error('no port');
  return `http://127.0.0.1:${String(addr.port)}`;
}

beforeAll(async () => {
  userSigner = (await LocalEs256Signer.generate('user-k1')).signer;
  gwSigner = (await LocalEs256Signer.generate('gw-k1')).signer;
  identityStub = await stub(false);
  umbrellaStub = await stub(true);
  identityBase = base(identityStub);
  umbrellaBase = base(umbrellaStub);
  gwRedis = await connectRedis({ url: GATEWAY_URL, name: 'gw-test' });
  idRedis = await connectRedis({ url: IDENTITY_URL, name: 'gw-test-writer' });
});
afterAll(async () => {
  await identityStub.close();
  await umbrellaStub.close();
  gwRedis.disconnect();
  idRedis.disconnect();
});
beforeEach(() => {
  seen.length = 0;
  slowMs = 0;
});

function deps(overrides: Partial<GatewayDeps> = {}): GatewayDeps {
  return {
    routes: defaultRoutes({ console: 'umbrella-console', shell: 'umbrella-shell' }),
    upstreams: {
      identity: new Upstream(identityBase, 2_000),
      umbrella: new Upstream(umbrellaBase, 300, undefined, new CircuitBreaker(3, 60_000)),
    },
    verifier: new JwtVerifier({ url: new URL(`${identityBase}/.well-known/jwks.json`) }),
    identityIssuer: ISSUER,
    revocations: new RevocationStore(gwRedis, 1025),
    signer: gwSigner,
    gatewayIssuer: GW_ISSUER,
    allowedOrigins: [ORIGIN],
    redis: gwRedis,
    logLevel: 'silent',
    trustProxy: false,
    ...overrides,
  };
}

async function consoleToken(
  claims: Record<string, unknown> = {},
  opts: { aud?: string; ttl?: number } = {},
) {
  const sid = randomUUID();
  const token = await userSigner.sign(
    { sid, adm: randomUUID(), scope: 'console', ...claims },
    {
      issuer: ISSUER,
      audience: opts.aud ?? 'umbrella-console',
      subject: 'subj-1',
      ttlSeconds: opts.ttl ?? 900,
      jwtId: randomUUID(),
    },
  );
  return { token, sid };
}

const web = { 'x-requested-with': 'suntek-web', origin: ORIGIN };

async function shellToken(claims: Record<string, unknown> = {}, aud = 'umbrella-shell') {
  const token = await userSigner.sign(
    { sid: randomUUID(), org_id: randomUUID(), membership_version: 3, amr: ['pwd'], ...claims },
    { issuer: ISSUER, audience: aud, subject: 'member-1', ttlSeconds: 900, jwtId: randomUUID() },
  );
  return token;
}

describe('gateway protected routes', () => {
  let gw: FastifyInstance;
  beforeAll(async () => {
    gw = await buildGateway(deps());
  });
  afterAll(async () => {
    await gw.close();
  });

  it('forwards an authenticated request with a verifiable assertion bound to method, path and exact body', async () => {
    const { token, sid } = await consoleToken();
    const payload = '{"b": 2,   "a": 1}';
    const r = await gw.inject({
      method: 'POST',
      url: '/v1/admin/products?x=1',
      headers: { ...web, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      payload,
    });
    expect(r.statusCode).toBe(200);
    expect(seen).toHaveLength(1);
    const req = seen[0];
    expect(req?.body.toString()).toBe(payload);
    expect(req?.headers.authorization).toBe(`Bearer ${token}`);
    const verifier = new AssertionVerifier({
      verifier: new JwtVerifier([await gwSigner.publicJwk()]),
      issuers: [GW_ISSUER],
      audience: 'umbrella-api',
      replay: { firstUse: () => Promise.resolve(true) },
    });
    const v = await verifier.verify(String(req?.headers[ASSERTION_HEADER]), {
      method: 'POST',
      path: '/v1/admin/products?x=1',
      body: req?.body,
    });
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.assertion.sid).toBe(sid);
      expect(v.assertion.subject).toBe('subj-1');
      expect(typeof v.assertion.claims.adm).toBe('string');
    }
  });

  it('strips forged identity headers and a client-supplied assertion', async () => {
    const { token } = await consoleToken();
    await gw.inject({
      method: 'GET',
      url: '/v1/admin/products',
      headers: {
        authorization: `Bearer ${token}`,
        'x-auth-org-id': 'forged',
        'x-auth-user': 'root',
        'x-forwarded-for': '1.2.3.4',
        'x-service-assertion-verified': 'true',
      },
    });
    const h = seen[0]?.headers ?? {};
    expect(h['x-auth-org-id']).toBeUndefined();
    expect(h['x-auth-user']).toBeUndefined();
    expect(h['x-service-assertion-verified']).toBeUndefined();
    expect(h['x-forwarded-for']).not.toContain('1.2.3.4');
    // Replace, never append: the assertion is the gateway's own.
    const forged = await gw.inject({
      method: 'GET',
      url: '/v1/admin/products',
      headers: { authorization: `Bearer ${token}`, [ASSERTION_HEADER]: 'forged.jwt.value' },
    });
    expect(forged.statusCode).toBe(200);
    expect(seen[1]?.headers[ASSERTION_HEADER]).not.toBe('forged.jwt.value');
  });

  it('rejects missing, wrong-audience, over-long and alg=none tokens before reaching the upstream', async () => {
    const wrongAud = (await consoleToken({}, { aud: 'umbrella-shell' })).token;
    const stranger = (await LocalEs256Signer.generate('user-k1')).signer;
    const untrusted = await stranger.sign(
      { sid: randomUUID(), adm: randomUUID() },
      {
        issuer: ISSUER,
        audience: 'umbrella-console',
        subject: 's',
        ttlSeconds: 300,
        jwtId: randomUUID(),
      },
    );
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(
      JSON.stringify({
        iss: ISSUER,
        aud: 'umbrella-console',
        sub: 's',
        sid: randomUUID(),
        adm: randomUUID(),
        exp: 9_999_999_999,
        iat: 1,
        nbf: 1,
        jti: 'x',
      }),
    ).toString('base64url');
    for (const auth of [
      undefined,
      `Bearer ${wrongAud}`,
      `Bearer ${untrusted}`,
      `Bearer ${header}.${body}.x`,
      'Basic abc',
    ]) {
      const r = await gw.inject({
        method: 'GET',
        url: '/v1/admin/products',
        headers: auth === undefined ? {} : { authorization: auth },
      });
      expect(r.statusCode).toBe(401);
    }
    const noAdm = (await consoleToken({ adm: undefined })).token;
    expect(
      (
        await gw.inject({
          method: 'GET',
          url: '/v1/admin/products',
          headers: { authorization: `Bearer ${noAdm}` },
        })
      ).statusCode,
    ).toBe(401);
    expect(seen).toHaveLength(0);
  });

  it('gate 5: a revoked sid is rejected on the very next request', async () => {
    const { token, sid } = await consoleToken();
    const ok = await gw.inject({
      method: 'GET',
      url: '/v1/admin/products',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(ok.statusCode).toBe(200);
    await new RevocationStore(idRedis, 1025).revoke([sid]);
    const after = await gw.inject({
      method: 'GET',
      url: '/v1/admin/products',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(after.statusCode).toBe(401);
    expect(after.json().error.message).toBe('Session revoked');
    expect(seen).toHaveLength(1);
  });

  it('enforces CSRF on unsafe methods', async () => {
    const { token } = await consoleToken();
    const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const noHeader = await gw.inject({
      method: 'POST',
      url: '/v1/admin/products',
      headers: auth,
      payload: '{}',
    });
    const badOrigin = await gw.inject({
      method: 'POST',
      url: '/v1/admin/products',
      headers: { ...auth, 'x-requested-with': 'suntek-web', origin: 'https://evil.example' },
      payload: '{}',
    });
    expect(noHeader.statusCode).toBe(403);
    expect(badOrigin.statusCode).toBe(403);
    expect(seen).toHaveLength(0);
  });

  it('refuses ambiguous paths and unknown prefixes (raw paths over a real socket)', async () => {
    // inject() and fetch() normalise dot segments, so send the raw request line with node:http.
    await gw.listen({ host: '127.0.0.1', port: 0 });
    const port = (gw.server.address() as AddressInfo).port;
    const raw = (path: string) =>
      new Promise<number>((resolve, reject) => {
        const r = httpRequest({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        r.on('error', reject);
        r.end();
      });
    for (const url of [
      '/v1/identity/../admin/products',
      '/v1/admin//products',
      '/v1/admin/%2e%2e/x',
      '/v1/admin/..%2fx',
      '/v1/nothing',
    ]) {
      expect(await raw(url)).toBe(404);
    }
    expect(seen).toHaveLength(0);
  });

  it('passes 5xx from the upstream through as the upstream answer', async () => {
    const { token } = await consoleToken();
    const r = await gw.inject({
      method: 'GET',
      url: '/v1/admin/boom',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(r.statusCode).toBe(502);
  });
});

describe('identity passthrough', () => {
  it('forwards without a token and relays every Set-Cookie, dropping hop-by-hop headers', async () => {
    const gw = await buildGateway(deps());
    const r = await gw.inject({
      method: 'POST',
      url: '/v1/identity/auth/login',
      headers: { ...web, 'content-type': 'application/json', 'x-auth-user': 'forged' },
      payload: '{"email":"a@b.test","password":"x"}',
    });
    expect(r.statusCode).toBe(200);
    expect(r.headers['set-cookie']).toEqual([
      '__Host-suntek_id=abc; Path=/; HttpOnly; Secure; SameSite=Lax',
      'b=2',
    ]);
    expect(r.headers.connection).not.toBe('close');
    await gw.close();
  });
});

describe('failure modes', () => {
  it('fails closed with 503 when Valkey is unreachable', async () => {
    const dead = createRedis({ url: 'redis://127.0.0.1:1/0', name: 'dead' });
    const gw = await buildGateway(
      deps({ revocations: new RevocationStore(dead, 1025), redis: dead }),
    );
    const { token } = await consoleToken();
    const r = await gw.inject({
      method: 'GET',
      url: '/v1/admin/products',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(r.statusCode).toBe(503);
    expect(seen).toHaveLength(0);
    expect((await gw.inject({ method: 'GET', url: '/health/ready' })).statusCode).toBe(503);
    await gw.close();
    dead.disconnect();
  });

  it('fails closed with 503 when the identity JWKS is unreachable', async () => {
    const gw = await buildGateway(
      deps({
        verifier: new JwtVerifier({ url: new URL('http://127.0.0.1:1/jwks.json'), timeoutMs: 200 }),
      }),
    );
    const { token } = await consoleToken();
    const r = await gw.inject({
      method: 'GET',
      url: '/v1/admin/products',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(r.statusCode).toBe(503);
    await gw.close();
  });

  it('times out slow upstreams with 504 and opens the circuit after repeated failures', async () => {
    const gw = await buildGateway(deps());
    const { token } = await consoleToken();
    slowMs = 600;
    const codes: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const r = await gw.inject({
        method: 'GET',
        url: '/v1/admin/products',
        headers: { authorization: `Bearer ${token}` },
      });
      codes.push(r.statusCode);
    }
    expect(codes.slice(0, 3)).toEqual([504, 504, 504]);
    expect(codes[3]).toBe(503);
    const ready = await gw.inject({ method: 'GET', url: '/health/ready' });
    expect(ready.json()).toMatchObject({ checks: { circuits: { umbrella: 'open' } } });
    await gw.close();
  });
});

describe('gateway shell routes (/v1/me/)', () => {
  let gw: FastifyInstance;
  beforeAll(async () => {
    gw = await buildGateway(deps());
  });
  afterAll(async () => {
    await gw.close();
  });

  async function forwarded(token: string) {
    seen.length = 0;
    const r = await gw.inject({
      method: 'GET',
      url: '/v1/me/workspace',
      headers: { authorization: `Bearer ${token}` },
    });
    return { status: r.statusCode, assertion: seen[0]?.headers[ASSERTION_HEADER] };
  }

  async function claimsOf(assertion: unknown): Promise<Record<string, unknown>> {
    const verifier = new AssertionVerifier({
      verifier: new JwtVerifier([await gwSigner.publicJwk()]),
      issuers: [GW_ISSUER],
      audience: 'umbrella-api',
      replay: { firstUse: () => Promise.resolve(true) },
    });
    const v = await verifier.verify(String(assertion), {
      method: 'GET',
      path: '/v1/me/workspace',
      body: undefined,
    });
    if (!v.ok) throw new Error(v.reason);
    return v.assertion.claims;
  }

  it('forwards org-scoped member tokens with org, membership version and MFA evidence', async () => {
    const withOtp = await forwarded(await shellToken({ amr: ['pwd', 'otp'] }));
    expect(withOtp.status).toBe(200);
    const c = await claimsOf(withOtp.assertion);
    expect(c).toMatchObject({ membership_version: 3, mfa: true });
    expect(typeof c.org_id).toBe('string');
    const passwordOnly = await forwarded(await shellToken());
    expect(await claimsOf(passwordOnly.assertion)).toMatchObject({ mfa: false });
  });

  it('refuses console tokens, tokens without org claims and identity-only tokens on member routes', async () => {
    const { token: consoleTok } = await consoleToken();
    expect((await forwarded(consoleTok)).status).toBe(401);
    expect((await forwarded(await shellToken({ org_id: undefined }))).status).toBe(401);
    expect((await forwarded(await shellToken({ membership_version: undefined }))).status).toBe(401);
    expect((await forwarded(await shellToken({}, 'umbrella-identity'))).status).toBe(401);
    expect(seen).toHaveLength(0);
  });

  it('refuses shell tokens on operator routes', async () => {
    const r = await gw.inject({
      method: 'GET',
      url: '/v1/admin/products',
      headers: { authorization: `Bearer ${await shellToken({ adm: randomUUID() })}` },
    });
    expect(r.statusCode).toBe(401);
  });
});

describe('gateway product routes (/v1/p/{productKey}/)', () => {
  let gw: FastifyInstance;
  let hrsStub: FastifyInstance;
  beforeAll(async () => {
    hrsStub = await stub(true);
    const d = deps();
    gw = await buildGateway({
      ...d,
      routes: [
        ...d.routes,
        ...productRoutes([{ productKey: 'suntek-hrs', upstream: base(hrsStub) }], 'umbrella-shell'),
      ],
      upstreams: { ...d.upstreams, 'product:suntek-hrs': new Upstream(base(hrsStub), 2_000) },
    });
  });
  afterAll(async () => {
    await gw.close();
    await hrsStub.close();
  });

  it('forwards to the product as /v1/… with an assertion for that product only', async () => {
    const body = JSON.stringify({ name: 'Asha' });
    const r = await gw.inject({
      method: 'POST',
      url: '/v1/p/suntek-hrs/employees?x=1',
      headers: {
        ...web,
        authorization: `Bearer ${await shellToken()}`,
        'content-type': 'application/json',
        'x-auth-org-id': randomUUID(),
        'x-auth-user': 'forged',
      },
      payload: body,
    });
    expect(r.statusCode).toBe(200);
    expect(seen).toHaveLength(1);
    const got = seen[0];
    if (!got) throw new Error('not forwarded');
    expect(got.url).toBe('/v1/employees?x=1');
    expect(got.headers['x-auth-org-id']).toBeUndefined();
    expect(got.headers['x-auth-user']).toBeUndefined();
    const verifierFor = async (audience: string) =>
      new AssertionVerifier({
        verifier: new JwtVerifier([await gwSigner.publicJwk()]),
        issuers: [GW_ISSUER],
        audience,
        replay: { firstUse: () => Promise.resolve(true) },
      });
    const input = { method: 'POST', path: '/v1/employees?x=1', body: Buffer.from(body) };
    const ok = await (
      await verifierFor('suntek-hrs-api')
    ).verify(String(got.headers[ASSERTION_HEADER]), input);
    expect(ok.ok).toBe(true);
    // The same assertion is useless against umbrella-api or another product.
    for (const aud of ['umbrella-api', 'suntek-healthos-api']) {
      const other = await (
        await verifierFor(aud)
      ).verify(String(got.headers[ASSERTION_HEADER]), input);
      expect(other.ok).toBe(false);
    }
  });

  it('answers 404 for unknown products and refuses console or org-less tokens', async () => {
    const unknown = await gw.inject({
      method: 'GET',
      url: '/v1/p/suntek-retail/items',
      headers: { authorization: `Bearer ${await shellToken()}` },
    });
    expect(unknown.statusCode).toBe(404);
    const { token: consoleTok } = await consoleToken();
    for (const token of [consoleTok, await shellToken({ org_id: undefined })]) {
      const r = await gw.inject({
        method: 'GET',
        url: '/v1/p/suntek-hrs/employees',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(r.statusCode).toBe(401);
    }
    expect(seen).toHaveLength(0);
  });

  it('keeps other planes working while a product is down', async () => {
    const d = deps();
    const down = await buildGateway({
      ...d,
      routes: [
        ...d.routes,
        ...productRoutes(
          [{ productKey: 'suntek-hrs', upstream: 'http://127.0.0.1:1' }],
          'umbrella-shell',
        ),
      ],
      upstreams: { ...d.upstreams, 'product:suntek-hrs': new Upstream('http://127.0.0.1:1', 500) },
    });
    const token = await shellToken();
    const hrs = await down.inject({
      method: 'GET',
      url: '/v1/p/suntek-hrs/employees',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(hrs.statusCode).toBeGreaterThanOrEqual(502);
    const me = await down.inject({
      method: 'GET',
      url: '/v1/me/workspace',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(me.statusCode).toBe(200);
    await down.close();
  });
});
