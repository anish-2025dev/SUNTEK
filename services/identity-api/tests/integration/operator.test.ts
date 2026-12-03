import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256 } from '@suntek/crypto-kit';
import {
  claimsOf,
  codeAt,
  cookieHeader,
  cookiesFrom,
  createHarness,
  createOperator,
  opId,
  PASSWORD,
  post,
  revocationErrors,
  type Harness,
} from './support/harness.js';

const COOKIE = '__Host-suntek_op';
let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});

async function signIn(op: Awaited<ReturnType<typeof createOperator>>, step = 0) {
  const login = await post(h.app, '/v1/identity/operator/login', {
    email: op.email,
    password: PASSWORD,
  });
  expect(login.statusCode).toBe(200);
  const { challengeId } = login.json<{ challengeId: string }>();
  const mfa = await post(h.app, '/v1/identity/operator/mfa', {
    challengeId,
    code: codeAt(op.secret, step),
  });
  return { challengeId, mfa };
}

describe('operator sign-in (password → mandatory TOTP)', () => {
  it('issues a console token bound to an MFA-verified session and a Strict __Host- cookie', async () => {
    const op = await createOperator(h);
    const { mfa } = await signIn(op);
    expect(mfa.statusCode).toBe(200);
    const body = mfa.json<{ accessToken: string; expiresIn: number }>();
    expect(body.expiresIn).toBe(900);
    const claims = await claimsOf(h, body.accessToken, 'umbrella-console');
    expect(claims.adm).toBe(op.adminId);
    expect(claims.sub).toBe(op.subject);
    const setCookie = String(mfa.headers['set-cookie']);
    expect(setCookie).toContain(`${COOKIE}=`);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/Secure/i);
    expect(setCookie).toMatch(/SameSite=Strict/i);
    expect(setCookie).toMatch(/Path=\//);
    const s = await h.admin.query(
      `select mfa_verified_at from identity.platform_admin_sessions where sid = $1`,
      [claims.sid],
    );
    expect(s.rows[0]?.mfa_verified_at).not.toBeNull();
  });

  it('returns identical 401s for an unknown email and a wrong password', async () => {
    const op = await createOperator(h);
    const unknown = await post(h.app, '/v1/identity/operator/login', {
      email: 'nobody@example.test',
      password: PASSWORD,
    });
    const wrong = await post(h.app, '/v1/identity/operator/login', {
      email: op.email,
      password: 'not the password at all',
    });
    expect(unknown.statusCode).toBe(401);
    expect(wrong.statusCode).toBe(401);
    expect(unknown.json().error).toEqual(wrong.json().error);
  });

  it('rejects a non-operator identity even with the right password', async () => {
    const op = await createOperator(h);
    await h.admin.query(
      `update identity.platform_admins set status = 'disabled' where admin_id = $1`,
      [op.adminId],
    );
    const r = await post(h.app, '/v1/identity/operator/login', {
      email: op.email,
      password: PASSWORD,
    });
    expect(r.statusCode).toBe(401);
  });

  it('rejects a wrong TOTP code and never issues tokens without MFA', async () => {
    const op = await createOperator(h);
    const login = await post(h.app, '/v1/identity/operator/login', {
      email: op.email,
      password: PASSWORD,
    });
    const { challengeId } = login.json<{ challengeId: string }>();
    const good = codeAt(op.secret);
    const bad = String((Number(good) + 1) % 1_000_000).padStart(6, '0');
    const r = await post(h.app, '/v1/identity/operator/mfa', { challengeId, code: bad });
    expect(r.statusCode).toBe(401);
    expect(r.headers['set-cookie']).toBeUndefined();
  });

  it('rejects a replayed TOTP step and a reused challenge', async () => {
    const op = await createOperator(h);
    const first = await signIn(op);
    expect(first.mfa.statusCode).toBe(200);
    const reuse = await post(h.app, '/v1/identity/operator/mfa', {
      challengeId: first.challengeId,
      code: codeAt(op.secret, 1),
    });
    expect(reuse.statusCode).toBe(401);
    const second = await signIn(op, 0);
    expect(second.mfa.statusCode).toBe(401);
  });

  it('caps MFA attempts per challenge', async () => {
    const op = await createOperator(h);
    const login = await post(h.app, '/v1/identity/operator/login', {
      email: op.email,
      password: PASSWORD,
    });
    const { challengeId } = login.json<{ challengeId: string }>();
    for (let i = 0; i < 5; i += 1) {
      await post(h.app, '/v1/identity/operator/mfa', { challengeId, code: '000000' });
    }
    const r = await post(h.app, '/v1/identity/operator/mfa', {
      challengeId,
      code: codeAt(op.secret),
    });
    expect(r.statusCode).toBe(401);
  });

  it('locks the account after 5 failures with 423 and keeps it locked for a correct password', async () => {
    const op = await createOperator(h);
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        post(h.app, '/v1/identity/operator/login', {
          email: op.email,
          password: 'wrong-password-x',
        }),
      ),
    );
    expect(results.every((r) => r.statusCode === 401 || r.statusCode === 423)).toBe(true);
    const row = await h.admin.query(
      `select failed_login_count, locked_until from identity.identities where identity_id = $1`,
      [op.identityId],
    );
    expect(Number(row.rows[0]?.failed_login_count)).toBeGreaterThanOrEqual(5);
    expect(row.rows[0]?.locked_until).not.toBeNull();
    const locked = await post(h.app, '/v1/identity/operator/login', {
      email: op.email,
      password: PASSWORD,
    });
    expect(locked.statusCode).toBe(423);
    expect(locked.json().error.code).toBe('ACCOUNT_LOCKED');
  });
});

describe('operator refresh rotation (RFC 9700)', () => {
  it('rotates, replays idempotently within the grace window, and revokes the family on reuse', async () => {
    const op = await createOperator(h);
    const { mfa } = await signIn(op);
    const c0 = cookiesFrom(mfa);
    const claims0 = await claimsOf(
      h,
      mfa.json<{ accessToken: string }>().accessToken,
      'umbrella-console',
    );
    const op1 = opId();
    const r1 = await post(h.app, '/v1/identity/operator/refresh', undefined, {
      cookie: cookieHeader(c0),
      'idempotency-key': op1,
    });
    expect(r1.statusCode).toBe(200);
    const c1 = cookiesFrom(r1);
    expect(c1[COOKIE]).toBeDefined();
    expect(c1[COOKIE]).not.toBe(c0[COOKIE]);

    // Same old token + same op id (a lost response) → the same successor, no revocation.
    const replay = await post(h.app, '/v1/identity/operator/refresh', undefined, {
      cookie: cookieHeader(c0),
      'idempotency-key': op1,
    });
    expect(replay.statusCode).toBe(200);
    expect(cookiesFrom(replay)[COOKIE]).toBe(c1[COOKIE]);

    // Same old token, different op id → reuse → whole family revoked in PG and Valkey.
    const reuse = await post(h.app, '/v1/identity/operator/refresh', undefined, {
      cookie: cookieHeader(c0),
      'idempotency-key': opId(),
    });
    expect(reuse.statusCode).toBe(401);
    const s = await h.admin.query(
      `select revoked_at from identity.platform_admin_sessions where sid = $1`,
      [claims0.sid],
    );
    expect(s.rows[0]?.revoked_at).not.toBeNull();
    expect(revocationErrors).toEqual([]);
    expect(await h.redis.exists(`revoked:sid:${claims0.sid}`)).toBe(1);
    const after = await post(h.app, '/v1/identity/operator/refresh', undefined, {
      cookie: cookieHeader(c1),
      'idempotency-key': opId(),
    });
    expect(after.statusCode).toBe(401);
  });

  it('serialises 10 parallel refreshes with one op id into a single rotation', async () => {
    const op = await createOperator(h);
    const { mfa } = await signIn(op);
    const c0 = cookiesFrom(mfa);
    const id = opId();
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        post(h.app, '/v1/identity/operator/refresh', undefined, {
          cookie: cookieHeader(c0),
          'idempotency-key': id,
        }),
      ),
    );
    expect(results.map((r) => r.statusCode)).toEqual(Array(10).fill(200));
    const successors = new Set(results.map((r) => cookiesFrom(r)[COOKIE]));
    expect(successors.size).toBe(1);
    const rotations = await h.admin.query(
      `select count(*)::int as n from identity.refresh_rotations where old_hash = $1`,
      [sha256(c0[COOKIE] ?? '')],
    );
    expect(rotations.rows[0]?.n).toBe(1);
  });

  it('revokes the family when parallel refreshes use different op ids', async () => {
    const op = await createOperator(h);
    const { mfa } = await signIn(op);
    const c0 = cookiesFrom(mfa);
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        post(h.app, '/v1/identity/operator/refresh', undefined, {
          cookie: cookieHeader(c0),
          'idempotency-key': opId(),
        }),
      ),
    );
    expect(results.filter((r) => r.statusCode === 200).length).toBeLessThanOrEqual(1);
    const live = await h.admin.query(
      `select count(*)::int as n from identity.platform_admin_sessions where admin_id = $1 and revoked_at is null`,
      [op.adminId],
    );
    expect(live.rows[0]?.n).toBe(0);
  });

  it('requires the CSRF header, an allowed Origin, and an idempotency key', async () => {
    const op = await createOperator(h);
    const { mfa } = await signIn(op);
    const cookie = cookieHeader(cookiesFrom(mfa));
    const noKey = await post(h.app, '/v1/identity/operator/refresh', undefined, { cookie });
    expect(noKey.statusCode).toBe(400);
    const badOrigin = await post(h.app, '/v1/identity/operator/refresh', undefined, {
      cookie,
      origin: 'https://evil.example',
      'idempotency-key': opId(),
    });
    expect(badOrigin.statusCode).toBe(403);
    const noHeader = await h.app.inject({
      method: 'POST',
      url: '/v1/identity/operator/refresh',
      headers: { cookie, origin: 'https://console.suntek.test', 'idempotency-key': opId() },
    });
    expect(noHeader.statusCode).toBe(400);
  });

  it('logout revokes the session in PostgreSQL and Valkey and clears the cookie', async () => {
    const op = await createOperator(h);
    const { mfa } = await signIn(op);
    const claims = await claimsOf(
      h,
      mfa.json<{ accessToken: string }>().accessToken,
      'umbrella-console',
    );
    const cookies = cookiesFrom(mfa);
    const out = await post(h.app, '/v1/identity/operator/logout', undefined, {
      cookie: cookieHeader(cookies),
    });
    expect(out.statusCode).toBe(204);
    expect(String(out.headers['set-cookie'])).toMatch(/Max-Age=0/);
    expect(await h.redis.exists(`revoked:sid:${claims.sid}`)).toBe(1);
    const outbox = await h.admin.query(
      `select count(*)::int as n from umbrella.outbox_events where event_type = 'identity.sessions_revoked.v1'`,
    );
    expect(outbox.rows[0]?.n).toBeGreaterThan(0);
    const refresh = await post(h.app, '/v1/identity/operator/refresh', undefined, {
      cookie: cookieHeader(cookies),
      'idempotency-key': opId(),
    });
    expect(refresh.statusCode).toBe(401);
  });
});
