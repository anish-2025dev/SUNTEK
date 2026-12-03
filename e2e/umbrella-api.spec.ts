import { expect, test } from '@playwright/test';

test.describe('umbrella-api (booted stack)', () => {
  test('is live and ready against PostgreSQL 18', async ({ request }) => {
    expect((await request.get('/health')).status()).toBe(200);
    const ready = await request.get('/ready');
    expect(ready.status()).toBe(200);
    expect(await ready.json()).toEqual({ status: 'ok' });
  });

  test('returns the standard error envelope and security headers', async ({ request }) => {
    const res = await request.get('/v1/does-not-exist');
    expect(res.status()).toBe(404);
    const body = (await res.json()) as { error: { code: string }; requestId: string };
    expect(body).toMatchObject({ error: { code: 'NOT_FOUND', retryable: false } });
    expect(body.requestId).toBe(res.headers()['x-request-id']);
    expect(res.headers()['x-content-type-options']).toBe('nosniff');
    expect(res.headers()['cache-control']).toBe('no-store');
  });
});
