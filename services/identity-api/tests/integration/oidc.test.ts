import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pkceS256Challenge } from '@suntek/crypto-kit';
import {
  activeOrg,
  addMembership,
  claimsOf,
  cookieHeader,
  cookiesFrom,
  createHarness,
  createIdentityWithPassword,
  PASSWORD,
  post,
  uniqueEmail,
  type Harness,
} from './support/harness.js';

const CLIENT = 'pos-desktop';
const REDIRECT = 'https://pos.suntek.test/callback';
let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.admin.query(
    `insert into identity.oauth_clients (client_id, client_kind, client_type, redirect_uris, allowed_scopes, allowed_audiences)
     values ($1, 'shell', 'public', $2, '{openid}', '{suntek-pos}')`,
    [CLIENT, [REDIRECT]],
  );
});
afterAll(async () => {
  await h.close();
});

async function signedIn() {
  const email = uniqueEmail();
  const who = await createIdentityWithPassword(h, email);
  const org = await activeOrg(h);
  const membershipId = await addMembership(h, org.organizationId, who.identityId);
  const r = await post(h.app, '/v1/identity/auth/login', { email, password: PASSWORD });
  expect(r.statusCode).toBe(200);
  return { ...who, org, membershipId, cookies: cookiesFrom(r) };
}

function authorize(cookies: Record<string, string>, params: Record<string, string>) {
  const verifier = randomBytes(32).toString('base64url');
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT,
    redirect_uri: REDIRECT,
    state: 'state-1234567',
    code_challenge: pkceS256Challenge(verifier),
    code_challenge_method: 'S256',
    nonce: 'nonce-abcdef',
    ...params,
  });
  return h.app
    .inject({
      method: 'GET',
      url: `/oauth2/authorize?${q.toString()}`,
      headers: { cookie: cookieHeader(cookies) },
    })
    .then((res) => ({ res, verifier, fields: formFields(res.body) }));
}

function formFields(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
    if (m[1] !== undefined && m[2] !== undefined) out[m[1]] = m[2];
  }
  return out;
}

function token(form: Record<string, string>) {
  return h.app.inject({
    method: 'POST',
    url: '/oauth2/token',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams(form).toString(),
  });
}

describe('OIDC discovery and JWKS', () => {
  it('advertises ES256 only, S256 PKCE only, and a JWKS with the signing kid', async () => {
    const d = await h.app.inject({ method: 'GET', url: '/.well-known/openid-configuration' });
    expect(d.statusCode).toBe(200);
    const doc = d.json<Record<string, unknown>>();
    expect(doc.id_token_signing_alg_values_supported).toEqual(['ES256']);
    expect(doc.code_challenge_methods_supported).toEqual(['S256']);
    const jwks = await h.app.inject({ method: 'GET', url: '/.well-known/jwks.json' });
    const keys = jwks.json<{ keys: { kty: string; alg: string; kid: string; d?: string }[] }>()
      .keys;
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.every((k) => k.kty === 'EC' && k.alg === 'ES256' && k.d === undefined)).toBe(true);
  });
});

describe('authorization code + PKCE (form_post)', () => {
  it('issues a single-use code via form_post and exchanges it with the right verifier', async () => {
    const s = await signedIn();
    const { res, verifier, fields } = await authorize(s.cookies, {
      organization_id: s.org.organizationId,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-security-policy']).toContain('form-action https://pos.suntek.test');
    expect(res.headers.location).toBeUndefined();
    expect(fields.state).toBe('state-1234567');
    expect(fields.code).toBeDefined();
    const exchange = {
      grant_type: 'authorization_code',
      code: fields.code ?? '',
      redirect_uri: REDIRECT,
      client_id: CLIENT,
      code_verifier: verifier,
    };
    const t = await token(exchange);
    expect(t.statusCode).toBe(200);
    expect(t.headers['cache-control']).toBe('no-store');
    const body = t.json<{ access_token: string; id_token: string; refresh_token: string }>();
    const access = await claimsOf(h, body.access_token, 'suntek-pos');
    expect(access.org_id).toBe(s.org.organizationId);
    expect(access.amr).toEqual(['pwd']);
    const id = await claimsOf(h, body.id_token, CLIENT);
    expect(id.nonce).toBe('nonce-abcdef');
    // Reuse of the same code fails.
    expect((await token(exchange)).statusCode).toBe(400);

    // Refresh grant rotates; reusing the old refresh token revokes the family.
    const r1 = await token({
      grant_type: 'refresh_token',
      refresh_token: body.refresh_token,
      client_id: CLIENT,
    });
    expect(r1.statusCode).toBe(200);
    const r2 = await token({
      grant_type: 'refresh_token',
      refresh_token: body.refresh_token,
      client_id: CLIENT,
    });
    expect(r2.json()).toEqual({ error: 'invalid_grant' });
    const r3 = await token({
      grant_type: 'refresh_token',
      refresh_token: r1.json<{ refresh_token: string }>().refresh_token,
      client_id: CLIENT,
    });
    expect(r3.statusCode).toBe(400);
    expect(await h.redis.exists(`revoked:sid:${access.sid}`)).toBe(1);
  });

  it('rejects a wrong verifier, a mismatched redirect and a different client', async () => {
    const s = await signedIn();
    for (const tamper of [
      { code_verifier: randomBytes(32).toString('base64url') },
      { redirect_uri: 'https://pos.suntek.test/other' },
      { client_id: 'other-client' },
    ]) {
      const { verifier, fields } = await authorize(s.cookies, {});
      const t = await token({
        grant_type: 'authorization_code',
        code: fields.code ?? '',
        redirect_uri: REDIRECT,
        client_id: CLIENT,
        code_verifier: verifier,
        ...tamper,
      });
      expect(t.statusCode).toBe(400);
      expect(t.json()).toEqual({ error: 'invalid_grant' });
    }
  });

  it('never redirects to an unregistered redirect_uri and rejects plain PKCE', async () => {
    const s = await signedIn();
    const bad = await authorize(s.cookies, { redirect_uri: 'https://evil.example/cb' });
    expect(bad.res.statusCode).toBe(400);
    expect(bad.res.body).not.toContain('evil.example');
    const plain = await authorize(s.cookies, { code_challenge_method: 'plain' });
    expect(plain.res.statusCode).toBe(400);
  });

  it('returns login_required without a session and access_denied for a foreign organization', async () => {
    const none = await authorize({}, {});
    expect(none.fields.error).toBe('login_required');
    const s = await signedIn();
    const other = await activeOrg(h);
    const denied = await authorize(s.cookies, { organization_id: other.organizationId });
    expect(denied.fields.error).toBe('access_denied');
    expect(denied.fields.code).toBeUndefined();
  });

  it('regression: refuses a code when the identity now requires MFA but the session was not MFA-verified', async () => {
    const s = await signedIn();
    await h.admin.query(
      `update umbrella.organization_memberships set is_owner = true where membership_id = $1`,
      [s.membershipId],
    );
    for (const params of [{ organization_id: s.org.organizationId }, {}]) {
      const r = await authorize(s.cookies, params);
      expect(r.fields.code).toBeUndefined();
      expect(r.fields.error).toBe('interaction_required');
    }
  });

  it('regression: refuses the code exchange once the organization is suspended', async () => {
    const s = await signedIn();
    const { verifier, fields } = await authorize(s.cookies, {
      organization_id: s.org.organizationId,
    });
    await h.admin.query(
      `update umbrella.organizations set status = 'suspended' where organization_id = $1`,
      [s.org.organizationId],
    );
    const t = await token({
      grant_type: 'authorization_code',
      code: fields.code ?? '',
      redirect_uri: REDIRECT,
      client_id: CLIENT,
      code_verifier: verifier,
    });
    expect(t.json()).toEqual({ error: 'invalid_grant' });
  });

  it('rejects unsupported grants', async () => {
    const t = await token({ grant_type: 'password', username: 'a', password: 'b' });
    expect(t.json()).toEqual({ error: 'unsupported_grant_type' });
  });
});
