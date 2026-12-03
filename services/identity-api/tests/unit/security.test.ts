import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { describe, expect, it } from 'vitest';
import { AppError } from '@suntek/contracts';
import { loadConfig } from '../../src/config.js';
import { HttpSinkSmsSender } from '../../src/sms/sms.js';
import { assertCsrf, clearCookie, readCookie, setCookie } from '../../src/security/cookies.js';
import { limiterKey } from '../../src/security/limits.js';
import { hashPassword, passwordProblems, verifyPassword } from '../../src/security/passwords.js';

const req = (headers: Record<string, string>) => ({ headers }) as unknown as FastifyRequest;
const TOKEN = 'a'.repeat(43);

describe('cookies', () => {
  it('reads only well-formed tokens from the named __Host- cookie', () => {
    expect(readCookie(req({ cookie: `x=1; __Host-suntek_op=${TOKEN}` }), 'operator')).toBe(TOKEN);
    expect(readCookie(req({ cookie: `__Host-suntek_op=${TOKEN}` }), 'identity')).toBeNull();
    expect(readCookie(req({ cookie: '__Host-suntek_op=short' }), 'operator')).toBeNull();
    expect(readCookie(req({ cookie: `__Host-suntek_op=${TOKEN};"` }), 'operator')).toBe(TOKEN);
    expect(readCookie(req({ cookie: `suntek_op=${TOKEN}` }), 'operator')).toBeNull();
    expect(readCookie(req({}), 'operator')).toBeNull();
  });

  it('sets HttpOnly, Secure, Path=/, the right SameSite, and clears with Max-Age=0', async () => {
    const app = Fastify();
    app.get('/', (_r, reply: FastifyReply) => {
      setCookie(reply, 'operator', TOKEN, 60, true);
      setCookie(reply, 'identity', TOKEN, 60, true);
      clearCookie(reply, 'organization', true);
      return 'ok';
    });
    const res = await app.inject({ method: 'GET', url: '/' });
    const list = res.headers['set-cookie'] as string[];
    expect(list).toHaveLength(3);
    expect(list[0]).toBe(
      `__Host-suntek_op=${TOKEN}; Path=/; HttpOnly; SameSite=Strict; Max-Age=60; Secure`,
    );
    expect(list[1]).toContain('SameSite=Lax');
    expect(list[2]).toBe(
      '__Host-suntek_org=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Secure',
    );
    expect(list.every((c) => !/Domain=/i.test(c))).toBe(true);
    await app.close();
  });
});

describe('CSRF', () => {
  const allowed = ['https://console.suntek.test'];
  it('requires the custom header and an allowed Origin when one is sent', () => {
    expect(() => {
      assertCsrf(req({ 'x-requested-with': 'suntek-web' }), allowed);
    }).not.toThrow();
    expect(() => {
      assertCsrf(req({ 'x-requested-with': 'suntek-web', origin: allowed[0] ?? '' }), allowed);
    }).not.toThrow();
    for (const h of [
      {},
      { 'x-requested-with': 'XMLHttpRequest' },
      { 'x-requested-with': 'suntek-web', origin: 'https://evil.example' },
      { 'x-requested-with': 'suntek-web', origin: 'null' },
    ]) {
      expect(() => {
        assertCsrf(req(h), allowed);
      }).toThrow(AppError);
    }
  });
});

describe('passwords', () => {
  it('hashes with Argon2id and verifies; unknown accounts always fail', async () => {
    const h = await hashPassword('correct horse battery staple');
    expect(h.startsWith('$argon2id$v=19$m=19456,t=2,p=1$')).toBe(true);
    expect(await verifyPassword(h, 'correct horse battery staple')).toBe(true);
    expect(await verifyPassword(h, 'wrong')).toBe(false);
    expect(await verifyPassword(null, 'anything')).toBe(false);
    expect(await verifyPassword('not-a-hash', 'anything')).toBe(false);
  });

  it('enforces length bounds and rejects trivially repetitive passwords', () => {
    expect(passwordProblems('short')).toBe('TOO_SHORT');
    expect(passwordProblems('a'.repeat(129))).toBe('TOO_LONG');
    expect(passwordProblems('abababababab')).toBe('TOO_SIMPLE');
    expect(passwordProblems('correct horse battery')).toBeNull();
  });
});

describe('limiter keys', () => {
  it('are opaque, fixed-length and separator-safe', () => {
    const k = limiterKey('user@example.test');
    expect(k).toHaveLength(43);
    expect(k).not.toContain('example');
    expect(limiterKey('a', 'bc')).not.toBe(limiterKey('ab', 'c'));
  });
});

describe('config', () => {
  const base = {
    IDENTITY_DB_URL: 'postgres://u:p@h/db',
    IDENTITY_REDIS_URL: 'redis://u:p@h:6379/0',
    IDENTITY_ISSUER: 'https://id.suntek.test',
    IDENTITY_SIGNING_KEY_PEM: 'x'.repeat(120),
    IDENTITY_SIGNING_KID: 'k1',
    SUNTEK_DATA_KEYS: 'k1:abc',
    SUNTEK_ACTIVE_DATA_KEY: 'k1',
    SUNTEK_LOOKUP_KEY: 'abc',
  };
  it('loads defaults for development', () => {
    const c = loadConfig(base);
    expect(c.PORT).toBe(4200);
    expect(c.COOKIE_SECURE).toBe(true);
    expect(c.SMS_PROVIDER).toBe('console');
  });
  it('refuses the console SMS provider and insecure cookies in deployed environments', () => {
    expect(() => loadConfig({ ...base, APP_ENV: 'production' })).toThrow(/SMS_PROVIDER/);
    expect(() =>
      loadConfig({
        ...base,
        APP_ENV: 'staging',
        SMS_PROVIDER: 'msg91',
        MSG91_AUTH_KEY: 'key-123456',
        MSG91_TEMPLATE_ID: 'tmpl',
        COOKIE_SECURE: 'false',
      }),
    ).toThrow(/COOKIE_SECURE/);
  });
  it('allows the SMS sink only on loopback in development or test', () => {
    const sink = { ...base, SMS_PROVIDER: 'sink', SMS_SINK_URL: 'http://127.0.0.1:4620/sms' };
    expect(loadConfig({ ...sink, APP_ENV: 'test' }).SMS_PROVIDER).toBe('sink');
    expect(() => loadConfig({ ...sink, APP_ENV: 'production' })).toThrow(/SMS_SINK_URL/);
    expect(() => loadConfig({ ...sink, APP_ENV: 'demo' })).toThrow(/SMS_SINK_URL/);
    for (const url of ['http://sms.example.com/x', 'https://127.0.0.1/x', 'http://10.0.0.5/x']) {
      expect(() => loadConfig({ ...sink, SMS_SINK_URL: url })).toThrow(/SMS_SINK_URL/);
    }
    expect(() => loadConfig({ ...base, SMS_PROVIDER: 'sink' })).toThrow(/SMS_SINK_URL/);
  });
  it('posts codes to the sink with a timeout and fails on errors', async () => {
    const calls: { url: string; body: string }[] = [];
    let status = 204;
    const fetchImpl = ((url: string, init: RequestInit) => {
      calls.push({ url, body: init.body as string });
      return Promise.resolve(new Response(null, { status }));
    }) as unknown as typeof fetch;
    const sender = new HttpSinkSmsSender('http://localhost:4620/sms', fetchImpl);
    await sender.sendOtp('+919876543210', '123456');
    expect(calls).toEqual([
      { url: 'http://localhost:4620/sms', body: '{"phone":"+919876543210","code":"123456"}' },
    ]);
    status = 500;
    await expect(sender.sendOtp('+919876543210', '123456')).rejects.toThrow(/500/);
    expect(() => new HttpSinkSmsSender('http://example.com/sms')).toThrow(/loopback/);
  });
  it('names invalid variables without echoing their values', () => {
    try {
      loadConfig({ ...base, IDENTITY_DB_URL: 'mysql://secret-password@h' });
      expect.unreachable();
    } catch (err) {
      expect(String(err)).toContain('IDENTITY_DB_URL');
      expect(String(err)).not.toContain('secret-password');
    }
  });
});
