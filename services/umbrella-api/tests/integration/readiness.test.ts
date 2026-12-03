import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { createTestDatabase, type TestDatabase } from '@suntek/umbrella-db/testing';

let t: TestDatabase;
let app: FastifyInstance;

beforeAll(async () => {
  t = await createTestDatabase();
  const control = t.db('umbrella_control_svc');
  app = await buildApp({
    config: { LOG_LEVEL: 'silent', TRUST_PROXY: false, APP_ENV: 'test' },
    dbs: { control, tenant: t.db('umbrella_tenant_svc') },
  });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await t.drop();
});

describe('readiness against real PostgreSQL 18', () => {
  it('is ready when the control database answers', async () => {
    const res = await app.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(200);
  });

  it('serves a valid OpenAPI 3.1 document outside production', async () => {
    const res = await app.inject({ method: 'GET', url: '/openapi.json' });
    expect(res.json().openapi).toBe('3.1.0');
  });
});
