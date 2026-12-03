import { describe, expect, it } from 'vitest';
import { CircuitBreaker } from '../../src/circuit-breaker.js';
import { loadConfig } from '../../src/config.js';
import { isForbiddenInbound, isSafePath } from '../../src/proxy.js';
import { defaultRoutes, matchRoute } from '../../src/routes-table.js';

describe('circuit breaker', () => {
  it('opens after the threshold, allows one half-open probe, and closes on success', () => {
    let t = 0;
    const b = new CircuitBreaker(2, 1000, () => t);
    expect(b.tryAcquire()).toBe(true);
    b.failure();
    expect(b.state).toBe('closed');
    b.failure();
    expect(b.state).toBe('open');
    expect(b.tryAcquire()).toBe(false);
    t = 1500;
    expect(b.state).toBe('half-open');
    expect(b.tryAcquire()).toBe(true);
    expect(b.tryAcquire()).toBe(false);
    b.failure();
    expect(b.state).toBe('open');
    t = 3000;
    expect(b.tryAcquire()).toBe(true);
    b.success();
    expect(b.state).toBe('closed');
  });
});

describe('paths and headers', () => {
  it('accepts plain paths and rejects traversal, encoded separators and double slashes', () => {
    expect(isSafePath('/v1/admin/products?q=a/b')).toBe(true);
    for (const p of [
      '/v1/../x',
      '/v1/./x',
      '//evil',
      '/v1/%2E%2E/x',
      '/v1/a%2fb',
      '/v1\\x',
      '/v1/%00',
      'v1/x',
    ]) {
      expect(isSafePath(p)).toBe(false);
    }
  });
  it('drops identity, forwarding and hop-by-hop headers', () => {
    for (const h of [
      'X-Auth-Org',
      'x-service-assertion',
      'X-Forwarded-For',
      'forwarded',
      'connection',
      'host',
      'transfer-encoding',
    ]) {
      expect(isForbiddenInbound(h)).toBe(true);
    }
    expect(isForbiddenInbound('authorization')).toBe(false);
    expect(isForbiddenInbound('content-type')).toBe(false);
  });
  it('matches the longest prefix', () => {
    const routes = defaultRoutes({ console: 'c', shell: 's' });
    expect(matchRoute(routes, '/v1/admin/x')?.upstream).toBe('umbrella');
    expect(matchRoute(routes, '/v1/identity/auth/login')?.kind).toBe('passthrough');
    expect(matchRoute(routes, '/v1/adminx')).toBeNull();
  });
});

describe('config', () => {
  const base = {
    GATEWAY_REDIS_URL: 'redis://gateway:p@h:6379/0',
    IDENTITY_ISSUER: 'https://id.suntek.test',
    IDENTITY_JWKS_URL: 'https://id.internal/.well-known/jwks.json',
    IDENTITY_UPSTREAM_URL: 'http://identity:4200',
    UMBRELLA_UPSTREAM_URL: 'http://umbrella:4100',
    GATEWAY_ISSUER: 'https://gateway.suntek.test',
    GATEWAY_ASSERTION_KEY_PEM: 'x'.repeat(120),
    GATEWAY_ASSERTION_KID: 'gw1',
  };
  it('requires an Origin allow-list and https issuers when deployed', () => {
    expect(loadConfig(base).PORT).toBe(4300);
    expect(() => loadConfig({ ...base, APP_ENV: 'production' })).toThrow(/ALLOWED_ORIGINS/);
    expect(() =>
      loadConfig({
        ...base,
        APP_ENV: 'production',
        ALLOWED_ORIGINS: 'https://a',
        IDENTITY_JWKS_URL: 'http://id/jwks',
      }),
    ).toThrow(/IDENTITY_JWKS_URL/);
  });
});
