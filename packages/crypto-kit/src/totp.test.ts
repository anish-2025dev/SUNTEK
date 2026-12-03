import { describe, expect, it } from 'vitest';
import {
  base32Decode,
  base32Encode,
  generateRecoveryCodes,
  generateTotpSecret,
  hotp,
  isValidPkceVerifier,
  normalizeRecoveryCode,
  otpauthUri,
  pkceS256Challenge,
  totp,
  verifyTotp,
} from './totp.js';

// RFC 6238 Appendix B (8 digits) with the seeds for each algorithm.
const SEED1 = Buffer.from('12345678901234567890');
const SEED256 = Buffer.from('12345678901234567890123456789012');
const SEED512 = Buffer.from('1234567890123456789012345678901234567890123456789012345678901234');
const VECTORS: [number, string, string, string][] = [
  [59, '94287082', '46119246', '90693936'],
  [1111111109, '07081804', '68084774', '25091201'],
  [1111111111, '14050471', '67062674', '99943326'],
  [1234567890, '89005924', '91819424', '93441116'],
  [2000000000, '69279037', '90698825', '38618901'],
  [20000000000, '65353130', '77737706', '47863826'],
];

describe('TOTP (RFC 6238)', () => {
  it.each(VECTORS)('t=%i matches the RFC vectors', (t, s1, s256, s512) => {
    expect(totp(SEED1, t, { digits: 8, algorithm: 'sha1' })).toBe(s1);
    expect(totp(SEED256, t, { digits: 8, algorithm: 'sha256' })).toBe(s256);
    expect(totp(SEED512, t, { digits: 8, algorithm: 'sha512' })).toBe(s512);
  });

  it('matches RFC 4226 HOTP vectors', () => {
    const expected = ['755224', '287082', '359152', '969429', '338314'];
    expected.forEach((code, i) => {
      expect(hotp(SEED1, BigInt(i))).toBe(code);
    });
  });

  it('accepts ±1 step, rejects further drift and malformed codes', () => {
    const secret = generateTotpSecret();
    const now = 1_700_000_000;
    expect(verifyTotp(secret, totp(secret, now - 30), { nowSeconds: now })).not.toBeNull();
    expect(verifyTotp(secret, totp(secret, now + 30), { nowSeconds: now })).not.toBeNull();
    expect(verifyTotp(secret, totp(secret, now - 90), { nowSeconds: now })).toBeNull();
    expect(verifyTotp(secret, '12345', { nowSeconds: now })).toBeNull();
    expect(verifyTotp(secret, 'abcdef', { nowSeconds: now })).toBeNull();
  });

  it('refuses to accept a step at or before the last used one (replay)', () => {
    const secret = generateTotpSecret();
    const now = 1_700_000_000;
    const code = totp(secret, now);
    const step = verifyTotp(secret, code, { nowSeconds: now });
    expect(step).not.toBeNull();
    expect(verifyTotp(secret, code, { nowSeconds: now, lastUsedStep: step })).toBeNull();
  });

  it('round-trips base32 and builds an otpauth URI', () => {
    const secret = generateTotpSecret();
    expect(base32Decode(base32Encode(secret)).equals(secret)).toBe(true);
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    const uri = new URL(otpauthUri(secret, 'Suntek', 'a@b.test'));
    expect(uri.protocol).toBe('otpauth:');
    expect(uri.host).toBe('totp');
    expect(uri.pathname).toBe('/Suntek:a%40b.test');
    expect(uri.searchParams.get('secret')).toBe(base32Encode(secret));
    expect(uri.searchParams.get('period')).toBe('30');
  });
});

describe('PKCE (RFC 7636)', () => {
  it('matches the RFC 7636 Appendix B vector', () => {
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    expect(pkceS256Challenge(verifier)).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
    expect(isValidPkceVerifier(verifier)).toBe(true);
    expect(isValidPkceVerifier('short')).toBe(false);
    expect(isValidPkceVerifier('a'.repeat(129))).toBe(false);
  });
});

describe('recovery codes', () => {
  it('generates 10 distinct normalised codes', () => {
    const codes = generateRecoveryCodes();
    expect(new Set(codes.map(normalizeRecoveryCode)).size).toBe(10);
    for (const c of codes) expect(normalizeRecoveryCode(c)).toMatch(/^[a-z0-9]{12}$/);
    expect(normalizeRecoveryCode(' ABCD-efgh-2345 ')).toBe('abcdefgh2345');
  });
});
