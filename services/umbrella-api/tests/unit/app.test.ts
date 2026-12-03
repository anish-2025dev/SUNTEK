import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { AppError } from '@suntek/contracts';
import { buildApp } from '../../src/app.js';
import type { Database } from '@suntek/umbrella-db';
import { loadConfig } from '../../src/config.js';

let app: FastifyInstance;
const db = new Kysely<Database>({
  dialect: new PostgresDialect({
    pool: new pg.Pool({
      max: 1,
      connectionString: 'postgres://nobody@127.0.0.1:1/none',
      connectionTimeoutMillis: 200,
    }),
  }),
});

beforeAll(async () => {
  app = await buildApp({
    config: { LOG_LEVEL: 'silent', TRUST_PROXY: false, APP_ENV: 'test' },
    dbs: { control: db, tenant: db },
  });
  app.post(
    '/_test/echo',
    { schema: { body: z.object({ n: z.number().int() }).strict() } },
    (req) => {
      const headers = Object.keys(req.headers).filter((h) => h.startsWith('x-auth-'));
      return { body: req.body, authHeaders: headers };
    },
  );
  app.get('/_test/conflict', () => {
    throw new AppError('VERSION_CONFLICT', 'stale', { details: { currentVersion: 2 } });
  });
  app.get('/_test/boom', () => {
    throw new Error('secret internals');
  });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await db.destroy();
});

describe('umbrella-api HTTP foundation', () => {
  it('serves liveness', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('reports not-ready with 503 envelope when the database is down', async () => {
    const res = await app.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE', retryable: true });
  });

  it('renders 404 as the standard envelope with a request id', async () => {
    const res = await app.inject({ method: 'GET', url: '/nope' });
    expect(res.statusCode).toBe(404);
    const body = res.json();
    expect(body.error.code).toBe('NOT_FOUND');
    expect(body.requestId).toMatch(/^req_/);
    expect(res.headers['x-request-id']).toBe(body.requestId);
  });

  it('propagates a well-formed caller request id and rejects a malformed one', async () => {
    const ok = await app.inject({
      method: 'GET',
      url: '/nope',
      headers: { 'x-request-id': 'abc12345-xyz' },
    });
    expect(ok.json().requestId).toBe('abc12345-xyz');
    const bad = await app.inject({
      method: 'GET',
      url: '/nope',
      headers: { 'x-request-id': 'bad id\n' },
    });
    expect(bad.json().requestId).toMatch(/^req_/);
  });

  it('returns VALIDATION_ERROR without echoing input values', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/_test/echo',
      payload: { n: 'SECRET-VALUE', extra: 1 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
    expect(res.body).not.toContain('SECRET-VALUE');
  });

  it('maps AppError to its status and hides unexpected errors', async () => {
    const c = await app.inject({ method: 'GET', url: '/_test/conflict' });
    expect(c.statusCode).toBe(409);
    expect(c.json().error).toEqual({
      code: 'VERSION_CONFLICT',
      message: 'stale',
      retryable: false,
      details: { currentVersion: 2 },
    });
    const b = await app.inject({ method: 'GET', url: '/_test/boom' });
    expect(b.statusCode).toBe(500);
    expect(b.body).not.toContain('secret internals');
  });

  it('strips client-supplied X-Auth-* headers', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/_test/echo',
      payload: { n: 1 },
      headers: { 'x-auth-org-id': 'evil', 'x-auth-sub': 'admin' },
    });
    expect(res.json().authHeaders).toEqual([]);
  });

  it('rejects oversized bodies with 413', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/_test/echo',
      payload: { n: 1, pad: 'x'.repeat(70_000) },
    });
    expect(res.statusCode).toBe(413);
    expect(res.json().error.code).toBe('PAYLOAD_TOO_LARGE');
  });
});

describe('config', () => {
  it('reports invalid variable names but never values', () => {
    expect(() => loadConfig({ UMBRELLA_DB_URL: 'mysql://user:hunter2@x' })).toThrow(
      /UMBRELLA_DB_URL/,
    );
    try {
      loadConfig({ UMBRELLA_DB_URL: 'mysql://user:hunter2@x' });
    } catch (e) {
      expect(String(e)).not.toContain('hunter2');
    }
  });
});

describe('deployed configuration guards', () => {
  const deployed = {
    APP_ENV: 'production',
    UMBRELLA_DB_URL: 'postgres://a@h/d',
    UMBRELLA_TENANT_DB_URL: 'postgres://b@h/d',
    IDENTITY_ISSUER: 'https://id.example.com',
    IDENTITY_JWKS_JSON: '{"keys":[]}',
    SUNTEK_DATA_KEYS: 'k:x',
    SUNTEK_ACTIVE_DATA_KEY: 'k',
    SUNTEK_LOOKUP_KEY: 'x',
    SERVICE_ASSERTION_MODE: 'required',
    GATEWAY_ISSUER: 'https://gw.example.com',
    GATEWAY_JWKS_JSON: '{"keys":[]}',
    UMBRELLA_REDIS_URL: 'redis://u@h:6379/0',
    UMBRELLA_LEASE_KEY_PEM: 'x'.repeat(120),
    UMBRELLA_LEASE_KID: 'lease-1',
  };

  it('requires the lease key and refuses private webhook targets when deployed', () => {
    expect(() => loadConfig(deployed)).not.toThrow();
    expect(() => loadConfig({ ...deployed, UMBRELLA_LEASE_KID: undefined })).toThrow(
      /UMBRELLA_LEASE_KID/,
    );
    expect(() => loadConfig({ ...deployed, WEBHOOK_ALLOW_PRIVATE_TARGETS: 'true' })).toThrow(
      /WEBHOOK_ALLOW_PRIVATE_TARGETS/,
    );
    expect(
      loadConfig({ ...deployed, APP_ENV: 'test', WEBHOOK_ALLOW_PRIVATE_TARGETS: 'true' })
        .WEBHOOK_ALLOW_PRIVATE_TARGETS,
    ).toBe(true);
  });
});

describe('operator routes without configured auth', () => {
  it('fail closed with 401 and advertise the bearer scheme in OpenAPI', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/admin/products' });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('UNAUTHORIZED');
    const spec = (await app.inject({ method: 'GET', url: '/openapi.json' })).json();
    expect(spec.components.securitySchemes.adminBearer).toMatchObject({
      type: 'http',
      scheme: 'bearer',
    });
    expect(spec.paths['/v1/admin/organizations'].post.security).toEqual([{ adminBearer: [] }]);
  });
});
