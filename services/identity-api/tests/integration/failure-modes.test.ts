import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRedis, RevocationStore, SlidingWindowLimiter } from '@suntek/redis-kit';
import { buildApp } from '../../src/app.js';
import { RevocationPublisher } from '../../src/modules/revocation.js';
import {
  codeAt,
  cookieHeader,
  cookiesFrom,
  createHarness,
  createOperator,
  createIdentityWithPassword,
  PASSWORD,
  post,
  uniqueEmail,
  type Harness,
} from './support/harness.js';

/** A Valkey client pointed at a closed port: every command fails fast (no offline queue). */
const deadRedis = () => createRedis({ url: 'redis://127.0.0.1:1/0', name: 'dead' });

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});

describe('Valkey outage', () => {
  it('fails sign-in closed with 503 (rate limits cannot be enforced) and reports not ready', async () => {
    const dead = deadRedis();
    const errors: string[] = [];
    const app = await buildApp({
      deps: {
        ...h.deps,
        limiter: new SlidingWindowLimiter(dead, 'identity'),
        revocations: new RevocationPublisher(new RevocationStore(dead, 1025), {
          error: (_o, msg) => errors.push(msg),
        }),
      },
      redis: dead,
      logLevel: 'silent',
      trustProxy: false,
    });
    try {
      const email = uniqueEmail();
      await createIdentityWithPassword(h, email);
      const r = await post(app, '/v1/identity/auth/login', { email, password: PASSWORD });
      expect(r.statusCode).toBe(503);
      expect(r.json().error).toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE', retryable: true });
      expect(r.headers['set-cookie']).toBeUndefined();
      const op = await createOperator(h);
      const o = await post(app, '/v1/identity/operator/login', {
        email: op.email,
        password: PASSWORD,
      });
      expect(o.statusCode).toBe(503);
      const ready = await app.inject({ method: 'GET', url: '/health/ready' });
      expect(ready.statusCode).toBe(503);
      expect(ready.json()).toMatchObject({ checks: { postgres: 'ok', redis: 'down' } });
      const live = await app.inject({ method: 'GET', url: '/health' });
      expect(live.statusCode).toBe(200);
    } finally {
      await app.close();
      dead.disconnect();
    }
  });

  it('still revokes in PostgreSQL and records the outbox event when the cache write fails', async () => {
    // Sign in with the healthy app, then log out through an app whose Valkey is down.
    const op = await createOperator(h);
    const login = await post(h.app, '/v1/identity/operator/login', {
      email: op.email,
      password: PASSWORD,
    });
    const { challengeId } = login.json<{ challengeId: string }>();
    const mfa = await post(h.app, '/v1/identity/operator/mfa', {
      challengeId,
      code: codeAt(op.secret),
    });
    expect(mfa.statusCode).toBe(200);
    const dead = deadRedis();
    const errors: string[] = [];
    const app = await buildApp({
      deps: {
        ...h.deps,
        revocations: new RevocationPublisher(new RevocationStore(dead, 1025), {
          error: (_o, msg) => errors.push(msg),
        }),
      },
      redis: dead,
      logLevel: 'silent',
      trustProxy: false,
    });
    try {
      const out = await post(app, '/v1/identity/operator/logout', undefined, {
        cookie: cookieHeader(cookiesFrom(mfa)),
      });
      expect(out.statusCode).toBe(204);
      expect(errors).toEqual(['revocation cache write failed; outbox will retry']);
      const s = await h.admin.query(
        `select count(*)::int as n from identity.platform_admin_sessions where admin_id = $1 and revoked_at is null`,
        [op.adminId],
      );
      expect(s.rows[0]?.n).toBe(0);
      const ev = await h.admin.query(
        `select payload from umbrella.outbox_events where event_type = 'identity.sessions_revoked.v1' order by created_at desc limit 1`,
      );
      expect(ev.rows[0]?.payload).toMatchObject({ sessionKind: 'operator', reason: 'logout' });
    } finally {
      await app.close();
      dead.disconnect();
    }
  });
});
