import { expect, test } from '@playwright/test';
import { UMBRELLA_API_URL } from './urls.js';

test.describe('umbrella-api (booted stack)', () => {
  test('is live and ready against PostgreSQL 18 (health needs no gateway assertion)', async ({
    request,
  }) => {
    expect((await request.get(`${UMBRELLA_API_URL}/health`)).status()).toBe(200);
    const ready = await request.get(`${UMBRELLA_API_URL}/ready`);
    expect(ready.status()).toBe(200);
    expect(await ready.json()).toEqual({ status: 'ok' });
  });

  test('returns the standard error envelope and security headers through the gateway', async ({
    request,
  }) => {
    const res = await request.get('/v1/does-not-exist');
    expect(res.status()).toBe(404);
    const body = (await res.json()) as { error: { code: string }; requestId: string };
    expect(body).toMatchObject({ error: { code: 'NOT_FOUND', retryable: false } });
    expect(body.requestId).toBe(res.headers()['x-request-id']);
    expect(res.headers()['x-content-type-options']).toBe('nosniff');
    expect(res.headers()['cache-control']).toBe('no-store');
  });

  test('operator API fails closed without a valid bearer token', async ({ request }) => {
    for (const headers of [{}, { authorization: 'Bearer not.a.jwt' }]) {
      const res = await request.post('/v1/admin/organizations', {
        headers: {
          ...headers,
          'x-requested-with': 'suntek-web',
          'idempotency-key': `e2e_${crypto.randomUUID().replaceAll('-', '')}`,
        },
        data: {},
      });
      expect(res.status()).toBe(401);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('UNAUTHORIZED');
    }
  });

  test('umbrella-api refuses direct calls that bypass the gateway', async ({ request }) => {
    const res = await request.get(`${UMBRELLA_API_URL}/v1/admin/products`, {
      headers: { 'x-auth-admin-id': 'forged', 'x-service-assertion': 'forged.jwt.value' },
    });
    expect(res.status()).toBe(401);
  });
});
