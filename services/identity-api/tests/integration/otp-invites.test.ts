import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lookupHash, sha256 } from '@suntek/crypto-kit';
import {
  activeOrg,
  addMembership,
  claimsOf,
  createHarness,
  createIdentityWithPassword,
  PASSWORD,
  post,
  uniqueEmail,
  type Harness,
} from './support/harness.js';

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});

const phone = () => `+9198${String(randomBytes(4).readUInt32BE() % 100_000_000).padStart(8, '0')}`;
const loginCode = () => `H${randomBytes(4).toString('hex').toUpperCase()}`;

async function employee(isOwner = false) {
  const p = phone();
  const code = loginCode();
  const who = await createIdentityWithPassword(h, uniqueEmail(), { phone: p });
  const org = await activeOrg(h, code);
  await addMembership(h, org.organizationId, who.identityId, isOwner);
  return { ...who, phone: p, loginCode: code, org };
}

const send = (lc: string, p: string) =>
  post(h.app, '/v1/identity/auth/otp/send', { loginCode: lc, phone: p });
const verify = (challengeId: string, lc: string, code: string) =>
  post(h.app, '/v1/identity/auth/otp/verify', { challengeId, loginCode: lc, code });

describe('employee sign-in (organization code + mobile + OTP)', () => {
  it('sends one SMS, verifies the code, and opens an organization session', async () => {
    const e = await employee();
    const s = await send(e.loginCode, e.phone);
    expect(s.statusCode).toBe(202);
    const { challengeId } = s.json<{ challengeId: string }>();
    const code = h.sms.lastCodeFor(e.phone);
    expect(code).toMatch(/^\d{6}$/);
    const v = await verify(challengeId, e.loginCode, code ?? '');
    expect(v.statusCode).toBe(200);
    const claims = await claimsOf(
      h,
      v.json<{ accessToken: string }>().accessToken,
      'umbrella-shell',
    );
    expect(claims.org_id).toBe(e.org.organizationId);
    expect(claims.amr).toEqual(['sms']);
    expect(String(v.headers['set-cookie'])).toContain('__Host-suntek_org=');
    // Single use.
    expect((await verify(challengeId, e.loginCode, code ?? '')).statusCode).toBe(401);
  });

  it('stores only a keyed hash of the code, never the code itself', async () => {
    const e = await employee();
    const { challengeId } = (await send(e.loginCode, e.phone)).json<{ challengeId: string }>();
    const code = h.sms.lastCodeFor(e.phone) ?? '';
    const row = await h.admin.query(
      `select code_hash from identity.otp_challenges where challenge_id = $1`,
      [challengeId],
    );
    const stored = row.rows[0]?.code_hash as Buffer;
    expect(stored.equals(sha256(code))).toBe(false);
    expect(stored.toString('hex')).not.toContain(Buffer.from(code).toString('hex'));
  });

  it('answers unknown phones and wrong organization codes exactly like a real send (no enumeration)', async () => {
    const e = await employee();
    const before = h.sms.sent.length;
    const unknown = await send(e.loginCode, phone());
    const wrongOrg = await send(loginCode(), e.phone);
    expect(unknown.statusCode).toBe(202);
    expect(wrongOrg.statusCode).toBe(202);
    expect(Object.keys(unknown.json<object>()).sort()).toEqual(['challengeId', 'expiresInSeconds']);
    expect(h.sms.sent.length).toBe(before);
    const decoy = unknown.json<{ challengeId: string }>().challengeId;
    expect((await verify(decoy, e.loginCode, '123456')).statusCode).toBe(401);
  });

  it('parallel sends within the cooldown produce one code and one challenge', async () => {
    const e = await employee();
    const before = h.sms.sent.filter((s) => s.phone === e.phone).length;
    const results = await Promise.all(Array.from({ length: 5 }, () => send(e.loginCode, e.phone)));
    expect(results.every((r) => r.statusCode === 202)).toBe(true);
    const ids = new Set(results.map((r) => r.json<{ challengeId: string }>().challengeId));
    expect(ids.size).toBe(1);
    expect(h.sms.sent.filter((s) => s.phone === e.phone).length - before).toBe(1);
  });

  it('caps attempts atomically under 10 parallel wrong guesses', async () => {
    const e = await employee();
    const { challengeId } = (await send(e.loginCode, e.phone)).json<{ challengeId: string }>();
    const real = h.sms.lastCodeFor(e.phone) ?? '';
    const wrong = real === '000000' ? '111111' : '000000';
    await Promise.all(Array.from({ length: 10 }, () => verify(challengeId, e.loginCode, wrong)));
    const row = await h.admin.query(
      `select attempts, max_attempts from identity.otp_challenges where challenge_id = $1`,
      [challengeId],
    );
    expect(row.rows[0]?.attempts).toBe(row.rows[0]?.max_attempts);
    // The real code no longer works once the cap is reached.
    expect((await verify(challengeId, e.loginCode, real)).statusCode).toBe(401);
  });

  it('rejects a code presented with another organization code', async () => {
    const e = await employee();
    const other = await employee();
    const { challengeId } = (await send(e.loginCode, e.phone)).json<{ challengeId: string }>();
    const v = await verify(challengeId, other.loginCode, h.sms.lastCodeFor(e.phone) ?? '');
    expect(v.statusCode).toBe(401);
  });

  it('sends owners to password + authenticator instead', async () => {
    const e = await employee(true);
    const { challengeId } = (await send(e.loginCode, e.phone)).json<{ challengeId: string }>();
    const v = await verify(challengeId, e.loginCode, h.sms.lastCodeFor(e.phone) ?? '');
    expect(v.statusCode).toBe(403);
    expect(v.headers['set-cookie']).toBeUndefined();
  });

  it('reports a provider failure as 503 without leaking anything', async () => {
    const e = await employee();
    h.sms.failNext = true;
    const r = await send(e.loginCode, e.phone);
    expect(r.statusCode).toBe(503);
    expect(r.json().error.retryable).toBe(true);
  });
});

describe('invitations (token only in POST bodies)', () => {
  async function invite(opts: { owner?: boolean; email?: string; hoursLeft?: number } = {}) {
    const org = await activeOrg(h);
    const creator = await createIdentityWithPassword(h, uniqueEmail());
    const token = randomBytes(32).toString('base64url');
    await h.admin.query(
      `insert into umbrella.invites (organization_id, intended_email_lookup_hash, grants_owner, token_hash, created_by, expires_at)
       values ($1, $2, $3, $4, $5, now() + make_interval(hours => $6))`,
      [
        org.organizationId,
        opts.email ? await lookupHash(h.deps.secrets, 'email', opts.email) : null,
        opts.owner ?? false,
        sha256(token),
        creator.identityId,
        opts.hoursLeft ?? 24,
      ],
    );
    return { org, token };
  }

  it('inspects and accepts with a new identity, then the invite is spent', async () => {
    const { org, token } = await invite({ owner: true });
    const ins = await post(h.app, '/v1/identity/invites/inspect', { token });
    expect(ins.statusCode).toBe(200);
    expect(ins.json()).toEqual({ organizationName: 'Test Org', grantsOwner: true });
    const email = uniqueEmail();
    const acc = await post(h.app, '/v1/identity/invites/accept', {
      token,
      email,
      password: PASSWORD,
    });
    expect(acc.statusCode).toBe(200);
    expect(acc.json()).toEqual({
      organizationId: org.organizationId,
      isOwner: true,
      mfaEnrollmentRequired: true,
    });
    const events = await h.admin.query(
      `select count(*)::int as n from umbrella.outbox_events where event_type = 'identity.membership_activated.v1'`,
    );
    expect(events.rows[0]?.n).toBeGreaterThan(0);
    const again = await post(h.app, '/v1/identity/invites/accept', {
      token,
      email,
      password: PASSWORD,
    });
    expect(again.statusCode).toBe(404);
    // The new owner must enroll MFA at first sign-in.
    const login = await post(h.app, '/v1/identity/auth/login', { email, password: PASSWORD });
    expect(login.json<{ status: string }>().status).toBe('mfa_enrollment_required');
  });

  it('rejects a weak password for a new identity', async () => {
    const { token } = await invite();
    const r = await post(h.app, '/v1/identity/invites/accept', {
      token,
      email: uniqueEmail(),
      password: 'short',
    });
    expect(r.statusCode).toBe(400);
  });

  it('requires an existing identity to prove its password', async () => {
    const email = uniqueEmail();
    await createIdentityWithPassword(h, email);
    const { token } = await invite();
    const wrong = await post(h.app, '/v1/identity/invites/accept', {
      token,
      email,
      password: 'not my password',
    });
    expect(wrong.statusCode).toBe(401);
    const right = await post(h.app, '/v1/identity/invites/accept', {
      token,
      email,
      password: PASSWORD,
    });
    expect(right.statusCode).toBe(200);
  });

  it('binds an addressed invite to its intended email', async () => {
    const { token } = await invite({ email: uniqueEmail() });
    const r = await post(h.app, '/v1/identity/invites/accept', {
      token,
      email: uniqueEmail(),
      password: PASSWORD,
    });
    expect(r.statusCode).toBe(404);
  });

  it('accepts exactly once under 5 parallel accepts', async () => {
    const { token } = await invite();
    const email = uniqueEmail();
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        post(h.app, '/v1/identity/invites/accept', { token, email, password: PASSWORD }),
      ),
    );
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(results.every((r) => r.statusCode < 500)).toBe(true);
    const ids = await h.admin.query(
      `select count(*)::int as n from identity.identities where email_lookup_hash = $1`,
      [await lookupHash(h.deps.secrets, 'email', email)],
    );
    expect(ids.rows[0]?.n).toBe(1);
  });

  it('treats unknown and revoked tokens identically', async () => {
    const { token } = await invite();
    await h.admin.query(`update umbrella.invites set revoked_at = now() where token_hash = $1`, [
      sha256(token),
    ]);
    const revoked = await post(h.app, '/v1/identity/invites/inspect', { token });
    const unknown = await post(h.app, '/v1/identity/invites/inspect', {
      token: randomBytes(32).toString('base64url'),
    });
    expect(revoked.statusCode).toBe(404);
    expect(unknown.statusCode).toBe(404);
    expect(revoked.json().error).toEqual(unknown.json().error);
  });
});
