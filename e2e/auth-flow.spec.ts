import { createHmac } from 'node:crypto';
import { expect, test, type APIResponse } from '@playwright/test';
import { GATEWAY_URL, UMBRELLA_API_URL } from './urls.js';

/**
 * Sprint 2 acceptance: operator sign-in through the gateway (password → TOTP), a console call that
 * reaches umbrella-api with a gateway assertion, refresh rotation, logout, and gate 5 (a revoked
 * session is refused on its next request). Needs E2E_ADMIN_EMAIL/PASSWORD and E2E_OPERATOR_TOTP_URI.
 */
const EMAIL = process.env.E2E_ADMIN_EMAIL ?? '';
const PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? '';
const TOTP_URI = process.env.E2E_OPERATOR_TOTP_URI ?? '';
const WEB = { 'x-requested-with': 'suntek-web', origin: GATEWAY_URL };
const OP_COOKIE = '__Host-suntek_op';

function base32Decode(input: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of input.replace(/=+$/, '').toUpperCase()) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s), `offset` steps from now. */
function totp(secret: Buffer, offset = 0): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + offset));
  const mac = createHmac('sha1', secret).update(counter).digest();
  const o = (mac[mac.length - 1] ?? 0) & 0x0f;
  const n = (mac.readUInt32BE(o) & 0x7fffffff) % 1_000_000;
  return String(n).padStart(6, '0');
}

function refreshCookie(res: APIResponse): string {
  const header = res
    .headersArray()
    .filter((h) => h.name.toLowerCase() === 'set-cookie')
    .map((h) => h.value)
    .find((v) => v.startsWith(`${OP_COOKIE}=`));
  const value = header?.split(';')[0]?.slice(OP_COOKIE.length + 1) ?? '';
  expect(value).toMatch(/^[A-Za-z0-9_-]{32,}$/);
  return value;
}

test.describe('operator sign-in through the gateway', () => {
  test.skip(!EMAIL || !PASSWORD || !TOTP_URI, 'E2E operator not provisioned');

  test('login → MFA → console call → refresh → logout → revoked token refused', async ({
    playwright,
  }, testInfo) => {
    // A fresh context with no cookie jar: cookies are sent explicitly, as the browser would.
    const request = await playwright.request.newContext({ baseURL: GATEWAY_URL });
    const secret = base32Decode(new URL(TOTP_URI).searchParams.get('secret') ?? '');

    const login = await request.post('/v1/identity/operator/login', {
      headers: WEB,
      data: { email: EMAIL, password: PASSWORD },
    });
    expect(login.status()).toBe(200);
    const { challengeId } = (await login.json()) as { challengeId: string };

    // A retry runs within the same 30 s step; use the next step so the replay guard allows it.
    const mfa = await request.post('/v1/identity/operator/mfa', {
      headers: WEB,
      data: { challengeId, code: totp(secret, testInfo.retry) },
    });
    expect(mfa.status()).toBe(200);
    const { accessToken } = (await mfa.json()) as { accessToken: string };
    const cookie0 = refreshCookie(mfa);

    const products = await request.get('/v1/admin/products', {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(products.status()).toBe(200);

    // The same bearer without the gateway's assertion is refused by umbrella-api itself.
    const direct = await request.get(`${UMBRELLA_API_URL}/v1/admin/products`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(direct.status()).toBe(401);

    const refreshed = await request.post('/v1/identity/operator/refresh', {
      headers: {
        ...WEB,
        cookie: `${OP_COOKIE}=${cookie0}`,
        'idempotency-key': `op_${crypto.randomUUID().replaceAll('-', '')}`,
      },
    });
    expect(refreshed.status()).toBe(200);
    const cookie1 = refreshCookie(refreshed);
    expect(cookie1).not.toBe(cookie0);
    const { accessToken: access2 } = (await refreshed.json()) as { accessToken: string };

    const out = await request.post('/v1/identity/operator/logout', {
      headers: { ...WEB, cookie: `${OP_COOKIE}=${cookie1}` },
    });
    expect(out.status()).toBe(204);

    // Gate 5: the still-unexpired access token is refused on the very next request.
    for (const token of [accessToken, access2]) {
      const after = await request.get('/v1/admin/products', {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(after.status()).toBe(401);
    }
    await request.dispose();
  });
});
