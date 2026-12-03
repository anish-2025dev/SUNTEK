import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(data: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of data) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32.charAt((value >>> (bits - 5)) & 31);
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32.charAt((value << (5 - bits)) & 31);
  return out;
}

export function base32Decode(input: string): Buffer {
  const clean = input.replace(/=+$/, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32.indexOf(ch);
    if (idx < 0) throw new Error('invalid base32');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export type TotpAlgorithm = 'sha1' | 'sha256' | 'sha512';

export interface TotpOptions {
  digits?: 6 | 8;
  periodSeconds?: number;
  algorithm?: TotpAlgorithm;
}

/** HOTP (RFC 4226) for one counter value. */
export function hotp(
  secret: Buffer,
  counter: bigint,
  digits = 6,
  algorithm: TotpAlgorithm = 'sha1',
) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(counter);
  const mac = createHmac(algorithm, secret).update(msg).digest();
  const offset = (mac[mac.length - 1] ?? 0) & 0x0f;
  const binary = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** digits).padStart(digits, '0');
}

export function totpStep(unixSeconds: number, periodSeconds = 30): bigint {
  return BigInt(Math.floor(unixSeconds / periodSeconds));
}

/** TOTP (RFC 6238) code for a given time. */
export function totp(secret: Buffer, unixSeconds: number, options: TotpOptions = {}): string {
  return hotp(
    secret,
    totpStep(unixSeconds, options.periodSeconds ?? 30),
    options.digits ?? 6,
    options.algorithm ?? 'sha1',
  );
}

/**
 * Verifies a code within ±`window` steps. Returns the matched step only when it is newer than
 * `lastUsedStep`, so a code can never be replayed (the caller persists the returned step atomically).
 * All candidate steps are compared in constant time.
 */
export function verifyTotp(
  secret: Buffer,
  code: string,
  options: TotpOptions & {
    nowSeconds?: number;
    window?: number;
    lastUsedStep?: bigint | null;
  } = {},
): bigint | null {
  const digits = options.digits ?? 6;
  if (!new RegExp(`^\\d{${String(digits)}}$`).test(code)) return null;
  const period = options.periodSeconds ?? 30;
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const current = totpStep(now, period);
  const window = BigInt(options.window ?? 1);
  let matched: bigint | null = null;
  for (let step = current - window; step <= current + window; step += 1n) {
    const expected = Buffer.from(hotp(secret, step, digits, options.algorithm ?? 'sha1'));
    if (timingSafeEqual(expected, Buffer.from(code)) && matched === null) matched = step;
  }
  if (matched === null) return null;
  if (
    options.lastUsedStep !== undefined &&
    options.lastUsedStep !== null &&
    matched <= options.lastUsedStep
  ) {
    return null;
  }
  return matched;
}

/** 160-bit TOTP secret (RFC 4226 recommendation). */
export function generateTotpSecret(): Buffer {
  return randomBytes(20);
}

/** `otpauth://` provisioning URI. Return it in a response body only, never in a URL or log. */
export function otpauthUri(secret: Buffer, issuer: string, account: string): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const params = new URLSearchParams({
    secret: base32Encode(secret),
    issuer,
    algorithm: 'SHA1',
    digits: '6',
    period: '30',
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/** PKCE S256 (RFC 7636 §4.2): BASE64URL(SHA256(ASCII(code_verifier))). */
export function pkceS256Challenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

/** RFC 7636 §4.1: 43–128 characters from the unreserved set. */
export function isValidPkceVerifier(verifier: string): boolean {
  return /^[A-Za-z0-9._~-]{43,128}$/.test(verifier);
}

/** Recovery codes, shown once: 10 × `xxxx-xxxx-xxxx` from a 32-symbol alphabet (60 bits each). */
export function generateRecoveryCodes(count = 10): string[] {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from({ length: count }, () => {
    const bytes = randomBytes(12);
    const chars = Array.from(bytes, (b) => alphabet[b % 31]);
    return `${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}-${chars.slice(8, 12).join('')}`;
  });
}

export function normalizeRecoveryCode(code: string): string {
  return code
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}
