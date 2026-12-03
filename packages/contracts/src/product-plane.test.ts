import { describe, expect, it } from 'vitest';
import {
  overallHealth,
  productApiAudience,
  productHealth,
  productPeerIssuer,
} from './product-plane.js';

const health = {
  schemaVersion: 1,
  productKey: 'suntek-hrs',
  version: '0.1.0',
  status: 'ok',
  checks: [{ name: 'database', status: 'ok' }],
  checkedAt: '2026-12-03T10:00:00.000Z',
};

describe('product plane contract', () => {
  it('derives the gateway audience and peer issuer from the product key', () => {
    expect(productApiAudience('suntek-hrs')).toBe('suntek-hrs-api');
    expect(productPeerIssuer('suntek-hrs')).toBe('urn:suntek:service:suntek-hrs');
  });

  it('accepts a strict health body and rejects extra fields, hosts and offsets', () => {
    expect(productHealth.safeParse(health).success).toBe(true);
    expect(productHealth.safeParse({ ...health, host: 'db.internal' }).success).toBe(false);
    expect(
      productHealth.safeParse({ ...health, checks: [{ name: 'db.internal:5432', status: 'ok' }] })
        .success,
    ).toBe(false);
    expect(
      productHealth.safeParse({ ...health, checkedAt: '2026-12-03T10:00:00+05:30' }).success,
    ).toBe(false);
    expect(productHealth.safeParse({ ...health, status: 'fine' }).success).toBe(false);
  });

  it('derives overall status: required down or missing is down, any non-ok is degraded', () => {
    const req = ['database'];
    expect(overallHealth([{ name: 'database', status: 'ok' }], req)).toBe('ok');
    expect(
      overallHealth(
        [
          { name: 'database', status: 'ok' },
          { name: 'umbrella', status: 'down' },
        ],
        req,
      ),
    ).toBe('degraded');
    expect(overallHealth([{ name: 'database', status: 'down' }], req)).toBe('down');
    expect(overallHealth([{ name: 'valkey', status: 'ok' }], req)).toBe('down');
  });
});
