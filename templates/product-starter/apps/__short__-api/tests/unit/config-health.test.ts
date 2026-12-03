import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { checkHealth } from '../../src/modules/umbrella/routes.js';

const jwks = JSON.stringify({ keys: [{ kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }] });
const base = {
  __SHORT___API_DB_URL: 'postgres://__short___app:pw@127.0.0.1:5432/__short__',
  __SHORT___REDIS_URL: 'redis://__short__:pw@127.0.0.1:6379/0',
  GATEWAY_ISSUER: 'http://gateway.test',
  GATEWAY_JWKS_JSON: jwks,
  UMBRELLA_INTERNAL_URL: 'http://umbrella.test',
  __SHORT___PEER_KEY_PEM: `-----BEGIN PRIVATE KEY-----\\n${'A'.repeat(120)}\\n-----END PRIVATE KEY-----`,
  __SHORT___PEER_KID: '__short__-peer',
  UMBRELLA_LEASE_JWKS_JSON: jwks,
};

describe('__short__-api configuration', () => {
  it('requires every trust input (there is no assertions-off mode)', () => {
    for (const key of Object.keys(base)) {
      const env = Object.fromEntries(Object.entries(base).filter(([k]) => k !== key));
      expect(() => loadConfig(env), key).toThrow(key);
    }
  });

  it('unescapes PEM newlines and parses JWKS JSON', () => {
    const c = loadConfig(base);
    expect(c.__SHORT___PEER_KEY_PEM.split('\n')).toHaveLength(3);
    expect(c.GATEWAY_JWKS_JSON.keys).toHaveLength(1);
    expect(c.PRODUCT_KEY).toBe('__PRODUCT_KEY__');
  });

  it('reports field names but never values on invalid input', () => {
    const secret = 'redis://__short__:super-secret@127.0.0.1:6379/0';
    let message = '';
    try {
      loadConfig({
        ...base,
        __SHORT___REDIS_URL: secret.replace('redis', 'http'),
        GATEWAY_JWKS_JSON: '{',
      });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('__SHORT___REDIS_URL');
    expect(message).toContain('GATEWAY_JWKS_JSON');
    expect(message).not.toContain('super-secret');
  });

  it('pairs the Umbrella caller issuer with its JWKS and requires https when deployed', () => {
    expect(() => loadConfig({ ...base, UMBRELLA_CALLER_ISSUER: 'urn:suntek:umbrella' })).toThrow(
      'UMBRELLA_CALLER_JWKS_JSON',
    );
    expect(() => loadConfig({ ...base, APP_ENV: 'production' })).toThrow('UMBRELLA_INTERNAL_URL');
    expect(
      loadConfig({
        ...base,
        APP_ENV: 'production',
        UMBRELLA_INTERNAL_URL: 'https://umbrella.internal',
      }).APP_ENV,
    ).toBe('production');
  });

  it('refuses another product key', () => {
    expect(() => loadConfig({ ...base, PRODUCT_KEY: 'healthos' })).toThrow('PRODUCT_KEY');
  });
});

describe('/_umbrella/health', () => {
  const now = () => new Date('2026-12-03T10:00:00.000Z');

  it('is down when a required probe fails or throws, degraded for optional ones', async () => {
    const ok = () => Promise.resolve(true);
    const fail = () => Promise.reject(new Error('boom'));
    expect(
      (
        await checkHealth(
          '__PRODUCT_KEY__',
          '0.1.0',
          [{ name: 'database', required: true, probe: ok }],
          now,
        )
      ).status,
    ).toBe('ok');
    expect(
      (
        await checkHealth(
          '__PRODUCT_KEY__',
          '0.1.0',
          [{ name: 'database', required: true, probe: fail }],
          now,
        )
      ).status,
    ).toBe('down');
    const degraded = await checkHealth(
      '__PRODUCT_KEY__',
      '0.1.0',
      [
        { name: 'database', required: true, probe: ok },
        { name: 'umbrella', required: false, probe: fail },
      ],
      now,
    );
    expect(degraded).toEqual({
      schemaVersion: 1,
      productKey: '__PRODUCT_KEY__',
      version: '0.1.0',
      status: 'degraded',
      checks: [
        { name: 'database', status: 'ok' },
        { name: 'umbrella', status: 'down' },
      ],
      checkedAt: '2026-12-03T10:00:00.000Z',
    });
  });
});
