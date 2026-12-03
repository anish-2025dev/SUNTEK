import { SignJWT, UnsecuredJWT, exportJWK, generateKeyPair } from 'jose';
import { createHmac } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { JwtVerifier, LocalEs256Signer, buildJwks } from './index.js';

const opts = { issuer: 'https://id.suntek.test', audience: 'umbrella-console' };
let signer: LocalEs256Signer;
let verifier: JwtVerifier;

beforeAll(async () => {
  signer = (await LocalEs256Signer.generate('key-2026-12')).signer;
  verifier = new JwtVerifier(await buildJwks([signer]));
});

async function mint(ttl = 900, extra: Record<string, unknown> = {}) {
  return signer.sign(
    { sid: 's1', ...extra },
    { ...opts, subject: 'subj', ttlSeconds: ttl, jwtId: 'j1' },
  );
}

describe('LocalEs256Signer + JwtVerifier', () => {
  it('signs and verifies ES256 with kid and required claims', async () => {
    const res = await verifier.verify(await mint(), { ...opts, requiredClaims: ['sid'] });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.kid).toBe('key-2026-12');
  });

  it('round-trips a PKCS#8 PEM', async () => {
    const { pkcs8Pem } = await LocalEs256Signer.generate('k2');
    const imported = await LocalEs256Signer.fromPkcs8Pem('k2', pkcs8Pem);
    const v = new JwtVerifier(await buildJwks([imported]));
    const t = await imported.sign({}, { ...opts, subject: 's', ttlSeconds: 60, jwtId: 'j' });
    expect((await v.verify(t, opts)).ok).toBe(true);
  });

  it('refuses TTL above 15 minutes', async () => {
    await expect(mint(901)).rejects.toThrow(/exceeds/);
  });

  it('rejects wrong audience, issuer and missing required claims', async () => {
    const t = await mint();
    expect((await verifier.verify(t, { ...opts, audience: 'healthos-api' })).ok).toBe(false);
    expect((await verifier.verify(t, { ...opts, issuer: 'https://evil' })).ok).toBe(false);
    expect((await verifier.verify(t, { ...opts, requiredClaims: ['org_id'] })).ok).toBe(false);
  });

  it('enforces maximum lifetime (service assertions <= 30s)', async () => {
    const t = await mint(60);
    expect(await verifier.verify(t, { ...opts, maxLifetimeSeconds: 30 })).toEqual({
      ok: false,
      reason: 'claims',
    });
    expect((await verifier.verify(await mint(30), { ...opts, maxLifetimeSeconds: 30 })).ok).toBe(
      true,
    );
  });

  it('rejects alg=none', async () => {
    const t = new UnsecuredJWT({ sid: 's' })
      .setIssuer(opts.issuer)
      .setAudience(opts.audience)
      .setSubject('x')
      .setJti('j')
      .setIssuedAt()
      .setExpirationTime('5m')
      .encode();
    expect((await verifier.verify(t, opts)).ok).toBe(false);
  });

  it('rejects HS256 algorithm substitution using the public key as HMAC secret', async () => {
    const jwk = await signer.publicJwk();
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', kid: jwk.kid, typ: 'JWT' })).toString(
      'base64url',
    );
    const now = Math.floor(Date.now() / 1000);
    const body = Buffer.from(
      JSON.stringify({
        iss: opts.issuer,
        aud: opts.audience,
        sub: 'x',
        jti: 'j',
        iat: now,
        nbf: now,
        exp: now + 60,
      }),
    ).toString('base64url');
    const sig = createHmac('sha256', JSON.stringify(jwk))
      .update(`${header}.${body}`)
      .digest('base64url');
    expect((await verifier.verify(`${header}.${body}.${sig}`, opts)).ok).toBe(false);
  });

  it('rejects tokens signed by an unknown key and supports overlapping rotation', async () => {
    const other = (await LocalEs256Signer.generate('key-2027-01')).signer;
    const t = await other.sign({}, { ...opts, subject: 's', ttlSeconds: 60, jwtId: 'j' });
    expect((await verifier.verify(t, opts)).ok).toBe(false);
    const rotated = new JwtVerifier(await buildJwks([signer, other]));
    expect((await rotated.verify(t, opts)).ok).toBe(true);
    expect((await rotated.verify(await mint(), opts)).ok).toBe(true);
  });

  it('reports expiry distinctly', async () => {
    const { privateKey } = {
      privateKey: (signer as unknown as { privateKey: Parameters<SignJWT['sign']>[0] }).privateKey,
    };
    const past = Math.floor(Date.now() / 1000) - 3600;
    const t = await new SignJWT({})
      .setProtectedHeader({ alg: 'ES256', kid: signer.kid })
      .setIssuer(opts.issuer)
      .setAudience(opts.audience)
      .setSubject('s')
      .setJti('j')
      .setIssuedAt(past)
      .setNotBefore(past)
      .setExpirationTime(past + 60)
      .sign(privateKey);
    expect(await verifier.verify(t, opts)).toEqual({ ok: false, reason: 'expired' });
  });

  it('refuses a JWKS containing private or non-P-256 keys', async () => {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const priv = { ...(await exportJWK(privateKey)), kid: 'x' };
    expect(() => new JwtVerifier([priv])).toThrow(/private/);
    const rsa = await generateKeyPair('RS256', { extractable: true });
    const rsaPub = { ...(await exportJWK(rsa.publicKey)), kid: 'r' };
    expect(() => new JwtVerifier([rsaPub])).toThrow(/P-256/);
  });
});
