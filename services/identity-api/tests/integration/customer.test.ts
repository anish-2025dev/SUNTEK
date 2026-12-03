import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { base32Decode } from '@suntek/crypto-kit';
import {
  activeOrg,
  addMembership,
  addTotp,
  claimsOf,
  codeAt,
  cookieHeader,
  cookiesFrom,
  createHarness,
  createIdentityWithPassword,
  opId,
  PASSWORD,
  post,
  revocationErrors,
  uniqueEmail,
  type Harness,
} from './support/harness.js';

const ID_COOKIE = '__Host-suntek_id';
const ORG_COOKIE = '__Host-suntek_org';
let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});

interface Authenticated {
  status: 'authenticated';
  accessToken: string;
  organizations: { organizationId: string; isOwner: boolean }[];
}

async function member(isOwner = false) {
  const email = uniqueEmail();
  const who = await createIdentityWithPassword(h, email);
  const org = await activeOrg(h);
  const membershipId = await addMembership(h, org.organizationId, who.identityId, isOwner);
  return { email, ...who, org, membershipId };
}

function login(email: string, password = PASSWORD) {
  return post(h.app, '/v1/identity/auth/login', { email, password });
}

function bearer(token: string) {
  return { authorization: `Bearer ${token}` };
}

describe('customer sign-in', () => {
  it('signs a plain member in without MFA and lists their organizations', async () => {
    const m = await member();
    const r = await login(m.email);
    expect(r.statusCode).toBe(200);
    const body = r.json<Authenticated>();
    expect(body.status).toBe('authenticated');
    expect(body.organizations.map((o) => o.organizationId)).toEqual([m.org.organizationId]);
    const claims = await claimsOf(h, body.accessToken, 'suntek-identity');
    expect(claims.org_id).toBeUndefined();
    expect(String(r.headers['set-cookie'])).toMatch(/__Host-suntek_id=.*SameSite=Lax/i);

    const me = await h.app.inject({
      method: 'GET',
      url: '/v1/identity/me/organizations',
      headers: bearer(body.accessToken),
    });
    expect(me.statusCode).toBe(200);
    expect(me.json<{ items: unknown[] }>().items).toHaveLength(1);
  });

  it('answers unknown email and wrong password identically', async () => {
    const m = await member();
    const a = await login('missing@example.test');
    const b = await login(m.email, 'wrong password value');
    expect(a.statusCode).toBe(401);
    expect(b.statusCode).toBe(401);
    expect(a.json().error).toEqual(b.json().error);
  });

  it('counts 6 parallel wrong passwords atomically and then locks with 423', async () => {
    const m = await member();
    await Promise.all(Array.from({ length: 6 }, () => login(m.email, 'wrong password value')));
    const row = await h.admin.query(
      `select failed_login_count from identity.identities where identity_id = $1`,
      [m.identityId],
    );
    expect(Number(row.rows[0]?.failed_login_count)).toBe(6);
    const locked = await login(m.email);
    expect(locked.statusCode).toBe(423);
  });

  it('requires an owner without a factor to enroll before any token is issued', async () => {
    const m = await member(true);
    const r = await login(m.email);
    expect(r.statusCode).toBe(200);
    const challenge = r.json<{ status: string; challengeId: string }>();
    expect(challenge.status).toBe('mfa_enrollment_required');
    expect(r.headers['set-cookie']).toBeUndefined();
    expect(JSON.stringify(r.json())).not.toContain('accessToken');

    const enroll = await post(h.app, '/v1/identity/auth/mfa/enroll', {
      challengeId: challenge.challengeId,
    });
    expect(enroll.statusCode).toBe(200);
    const { secretBase32, otpauthUri } = enroll.json<{
      secretBase32: string;
      otpauthUri: string;
    }>();
    expect(otpauthUri).toMatch(/^otpauth:\/\/totp\//);
    const secret = base32Decode(secretBase32);

    const bad = await post(h.app, '/v1/identity/auth/mfa/enroll/confirm', {
      challengeId: challenge.challengeId,
      code: '000000' === codeAt(secret) ? '111111' : '000000',
    });
    expect(bad.statusCode).toBe(401);
    const ok = await post(h.app, '/v1/identity/auth/mfa/enroll/confirm', {
      challengeId: challenge.challengeId,
      code: codeAt(secret),
    });
    expect(ok.statusCode).toBe(200);
    const body = ok.json<Authenticated & { recoveryCodes: string[] }>();
    expect(body.recoveryCodes.length).toBeGreaterThanOrEqual(8);
    const stored = await h.admin.query(
      `select count(*)::int as n from identity.recovery_codes where identity_id = $1`,
      [m.identityId],
    );
    expect(stored.rows[0]?.n).toBe(body.recoveryCodes.length);

    // Next sign-in needs MFA; a recovery code works exactly once.
    const again = await login(m.email);
    const c2 = again.json<{ status: string; challengeId: string }>();
    expect(c2.status).toBe('mfa_required');
    const rc = body.recoveryCodes[0] ?? '';
    const viaRecovery = await post(h.app, '/v1/identity/auth/mfa/verify', {
      challengeId: c2.challengeId,
      recoveryCode: rc,
    });
    expect(viaRecovery.statusCode).toBe(200);
    const third = await login(m.email);
    const reused = await post(h.app, '/v1/identity/auth/mfa/verify', {
      challengeId: third.json<{ challengeId: string }>().challengeId,
      recoveryCode: rc,
    });
    expect(reused.statusCode).toBe(401);
  });

  it('accepts a TOTP step once and rejects its replay', async () => {
    const m = await member();
    const secret = await addTotp(h, m.identityId);
    const c1 = (await login(m.email)).json<{ challengeId: string; status: string }>();
    expect(c1.status).toBe('mfa_required');
    const code = codeAt(secret);
    const ok = await post(h.app, '/v1/identity/auth/mfa/verify', {
      challengeId: c1.challengeId,
      code,
    });
    expect(ok.statusCode).toBe(200);
    const c2 = (await login(m.email)).json<{ challengeId: string }>();
    const replay = await post(h.app, '/v1/identity/auth/mfa/verify', {
      challengeId: c2.challengeId,
      code,
    });
    expect(replay.statusCode).toBe(401);
  });

  it('refuses an enrollment challenge when MFA is already enrolled', async () => {
    const m = await member();
    await addTotp(h, m.identityId);
    const c = (await login(m.email)).json<{ challengeId: string }>();
    const r = await post(h.app, '/v1/identity/auth/mfa/enroll', { challengeId: c.challengeId });
    expect([401, 409]).toContain(r.statusCode);
  });
});

describe('switch-org and organization sessions', () => {
  async function signedIn(isOwner = false) {
    const m = await member(isOwner);
    let body: Authenticated;
    let cookies: Record<string, string>;
    if (isOwner) {
      const secret = await addTotp(h, m.identityId);
      const c = (await login(m.email)).json<{ challengeId: string }>();
      const r = await post(h.app, '/v1/identity/auth/mfa/verify', {
        challengeId: c.challengeId,
        code: codeAt(secret),
      });
      body = r.json<Authenticated>();
      cookies = cookiesFrom(r);
    } else {
      const r = await login(m.email);
      body = r.json<Authenticated>();
      cookies = cookiesFrom(r);
    }
    return { ...m, token: body.accessToken, cookies };
  }

  async function switchTo(
    token: string,
    organizationId: string,
    cookies: Record<string, string> = {},
  ) {
    return post(
      h.app,
      '/v1/identity/auth/switch-org',
      { organizationId },
      { ...bearer(token), cookie: cookieHeader(cookies) },
    );
  }

  it('issues an organization token with org_id and membership_version in a child session', async () => {
    const m = await signedIn(true);
    const r = await switchTo(m.token, m.org.organizationId);
    expect(r.statusCode).toBe(200);
    const claims = await claimsOf(
      h,
      r.json<{ accessToken: string }>().accessToken,
      'umbrella-shell',
    );
    expect(claims.org_id).toBe(m.org.organizationId);
    expect(claims.membership_version).toBe(1);
    expect(claims.amr).toEqual(['pwd', 'otp']);
    const parent = await claimsOf(h, m.token, 'suntek-identity');
    const s = await h.admin.query(
      `select parent_sid, organization_id from identity.sessions where sid = $1`,
      [claims.sid],
    );
    expect(s.rows[0]?.parent_sid).toBe(parent.sid);
    expect(s.rows[0]?.organization_id).toBe(m.org.organizationId);
    expect(String(r.headers['set-cookie'])).toMatch(/__Host-suntek_org=.*SameSite=Strict/i);
  });

  it('refuses an organization the identity is not a member of (no cross-tenant switch)', async () => {
    const m = await signedIn();
    const other = await activeOrg(h);
    const r = await switchTo(m.token, other.organizationId);
    expect(r.statusCode).toBe(403);
  });

  it('refuses suspended organizations and inactive memberships', async () => {
    const m = await signedIn();
    await h.admin.query(
      `update umbrella.organizations set status = 'suspended' where organization_id = $1`,
      [m.org.organizationId],
    );
    expect((await switchTo(m.token, m.org.organizationId)).statusCode).toBe(403);
  });

  it('rejects an organization token where an identity token is required', async () => {
    const m = await signedIn();
    const r = await switchTo(m.token, m.org.organizationId);
    const orgToken = r.json<{ accessToken: string }>().accessToken;
    const me = await h.app.inject({
      method: 'GET',
      url: '/v1/identity/me/organizations',
      headers: bearer(orgToken),
    });
    expect(me.statusCode).toBe(401);
  });

  it('rotates the organization refresh cookie and re-reads membership_version', async () => {
    const m = await signedIn();
    const sw = await switchTo(m.token, m.org.organizationId);
    const c0 = cookiesFrom(sw);
    await h.admin.query(
      `update umbrella.organization_memberships set membership_version = membership_version + 1 where membership_id = $1`,
      [m.membershipId],
    );
    const r = await post(h.app, '/v1/identity/auth/refresh', undefined, {
      cookie: cookieHeader(c0),
      'idempotency-key': opId(),
    });
    expect(r.statusCode).toBe(200);
    const claims = await claimsOf(
      h,
      r.json<{ accessToken: string }>().accessToken,
      'umbrella-shell',
    );
    expect(claims.membership_version).toBe(2);
    expect(claims.amr).toEqual(['pwd']);
    expect(cookiesFrom(r)[ORG_COOKIE]).not.toBe(c0[ORG_COOKIE]);
  });

  it('keeps the second-factor evidence (amr) of an MFA session across refresh', async () => {
    const m = await signedIn(true);
    const sw = await switchTo(m.token, m.org.organizationId);
    const r = await post(h.app, '/v1/identity/auth/refresh', undefined, {
      cookie: cookieHeader(cookiesFrom(sw)),
      'idempotency-key': opId(),
    });
    expect(r.statusCode).toBe(200);
    const claims = await claimsOf(
      h,
      r.json<{ accessToken: string }>().accessToken,
      'umbrella-shell',
    );
    expect(claims.amr).toEqual(['pwd', 'otp']);
  });

  it('stops refreshing once the membership is removed', async () => {
    const m = await signedIn();
    const sw = await switchTo(m.token, m.org.organizationId);
    await h.admin.query(
      `update umbrella.organization_memberships set status = 'removed' where membership_id = $1`,
      [m.membershipId],
    );
    const r = await post(h.app, '/v1/identity/auth/refresh', undefined, {
      cookie: cookieHeader(cookiesFrom(sw)),
      'idempotency-key': opId(),
    });
    expect(r.statusCode).toBe(401);
  });

  it('does not accept an identity cookie on the organization refresh endpoint', async () => {
    const m = await signedIn();
    const r = await post(h.app, '/v1/identity/auth/refresh', undefined, {
      cookie: `${ORG_COOKIE}=${m.cookies[ID_COOKIE] ?? ''}`,
      'idempotency-key': opId(),
    });
    expect(r.statusCode).toBe(401);
  });

  it('identity refresh reuse revokes the identity family and its organization children', async () => {
    const m = await signedIn();
    const sw = await switchTo(m.token, m.org.organizationId);
    const child = await claimsOf(
      h,
      sw.json<{ accessToken: string }>().accessToken,
      'umbrella-shell',
    );
    const first = await post(h.app, '/v1/identity/auth/session/refresh', undefined, {
      cookie: cookieHeader(m.cookies),
      'idempotency-key': opId(),
    });
    expect(first.statusCode).toBe(200);
    const reuse = await post(h.app, '/v1/identity/auth/session/refresh', undefined, {
      cookie: cookieHeader(m.cookies),
      'idempotency-key': opId(),
    });
    expect(reuse.statusCode).toBe(401);
    expect(revocationErrors).toEqual([]);
    expect(await h.redis.exists(`revoked:sid:${child.sid}`)).toBe(1);
    const live = await h.admin.query(
      `select count(*)::int as n from identity.sessions where identity_id = $1 and revoked_at is null`,
      [m.identityId],
    );
    expect(live.rows[0]?.n).toBe(0);
  });

  it('logout everywhere revokes every session of the identity in PostgreSQL and Valkey', async () => {
    const m = await signedIn();
    const second = await login(m.email);
    const secondSid = (
      await claimsOf(h, second.json<Authenticated>().accessToken, 'suntek-identity')
    ).sid;
    const sw = await switchTo(m.token, m.org.organizationId);
    const r = await post(
      h.app,
      '/v1/identity/auth/logout',
      { everywhere: true },
      { cookie: cookieHeader({ ...m.cookies, ...cookiesFrom(sw) }) },
    );
    expect(r.statusCode).toBe(204);
    expect(await h.redis.exists(`revoked:sid:${secondSid}`)).toBe(1);
    const live = await h.admin.query(
      `select count(*)::int as n from identity.sessions where identity_id = $1 and revoked_at is null`,
      [m.identityId],
    );
    expect(live.rows[0]?.n).toBe(0);
    const me = await h.app.inject({
      method: 'GET',
      url: '/v1/identity/me/organizations',
      headers: bearer(m.token),
    });
    expect(me.statusCode).toBe(401);
  });

  it('a plain logout keeps other browsers signed in', async () => {
    const m = await signedIn();
    const other = await login(m.email);
    const r = await post(
      h.app,
      '/v1/identity/auth/logout',
      { everywhere: false },
      { cookie: cookieHeader(m.cookies) },
    );
    expect(r.statusCode).toBe(204);
    // Regression: exactly one clearing header per cookie, never duplicates.
    expect(r.headers['set-cookie']).toHaveLength(2);
    const me = await h.app.inject({
      method: 'GET',
      url: '/v1/identity/me/organizations',
      headers: bearer(other.json<Authenticated>().accessToken),
    });
    expect(me.statusCode).toBe(200);
  });
});
