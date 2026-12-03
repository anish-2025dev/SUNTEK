import Fastify from 'fastify';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { AppError } from '@suntek/contracts';
import { registerErrorHandling } from './errors.js';

async function appThrowing(error: unknown) {
  const app = Fastify({ logger: false });
  registerErrorHandling(app);
  app.get('/x', () => {
    throw error;
  });
  await app.ready();
  return app;
}

describe('error envelope (V4 §9)', () => {
  it('renders an AppError as the standard envelope with Retry-After when given', async () => {
    const app = await appThrowing(
      new AppError('MAINTENANCE_MODE', 'Down for maintenance', {
        productKey: 'suntek-hrs',
        retryAfterSeconds: 120,
      }),
    );
    const r = await app.inject({ method: 'GET', url: '/x' });
    expect(r.statusCode).toBe(503);
    expect(r.headers['retry-after']).toBe('120');
    expect(r.json()).toEqual({
      error: {
        code: 'MAINTENANCE_MODE',
        message: 'Down for maintenance',
        retryable: true,
        productKey: 'suntek-hrs',
      },
      requestId: expect.any(String) as string,
    });
    await app.close();
  });

  it('ignores invalid Retry-After values and caps them at one day', () => {
    expect(new AppError('RATE_LIMITED', 'x', { retryAfterSeconds: -5 }).retryAfterSeconds).toBe(
      undefined,
    );
    expect(new AppError('RATE_LIMITED', 'x', { retryAfterSeconds: 1.5 }).retryAfterSeconds).toBe(
      undefined,
    );
    expect(
      new AppError('RATE_LIMITED', 'x', { retryAfterSeconds: 10_000_000 }).retryAfterSeconds,
    ).toBe(86_400);
  });

  it('never echoes database constraint details', async () => {
    const dbError = new pg.DatabaseError('duplicate key value violates "secret_idx"', 0, 'error');
    dbError.code = '23505';
    const app = await appThrowing(dbError);
    const r = await app.inject({ method: 'GET', url: '/x' });
    expect(r.statusCode).toBe(409);
    expect(r.body).not.toContain('secret_idx');
    expect(r.headers['retry-after']).toBeUndefined();
    await app.close();
  });

  it('hides unexpected errors behind INTERNAL', async () => {
    const app = await appThrowing(new Error('stack details with /etc/passwd'));
    const r = await app.inject({ method: 'GET', url: '/x' });
    expect(r.statusCode).toBe(500);
    expect(r.json<{ error: { code: string } }>().error.code).toBe('INTERNAL');
    expect(r.body).not.toContain('passwd');
    await app.close();
  });
});
