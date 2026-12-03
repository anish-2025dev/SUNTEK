import { describe, expect, it } from 'vitest';
import type { Access, Risk } from '@suntek/contracts';
import { decide, riskFor } from './policy.js';

const H = 60 * 60 * 1000;
const grace = 24 * H;
const allowed = (risk: Risk, access: Access | null, fresh: boolean, ageMs: number) =>
  decide({ risk, access, fresh, ageMs, graceMs: grace });

describe('R-5 decision matrix', () => {
  it('fresh snapshots apply immediately, including suspension and read-only', () => {
    for (const r of ['read', 'low', 'high'] as const)
      expect(allowed(r, 'full', true, 0).allowed).toBe(true);
    expect(allowed('read', 'read', true, 0)).toEqual({ allowed: true, mode: 'fresh' });
    expect(allowed('low', 'read', true, 0)).toMatchObject({
      allowed: false,
      code: 'PRODUCT_READ_ONLY',
    });
    expect(allowed('high', 'read', true, 0)).toMatchObject({
      allowed: false,
      code: 'PRODUCT_READ_ONLY',
    });
    for (const r of ['read', 'low', 'high'] as const) {
      expect(allowed(r, 'none', true, 0)).toMatchObject({
        allowed: false,
        code: 'PRODUCT_SUSPENDED',
      });
    }
  });

  it('within the grace: read/low follow the last state, high fails closed', () => {
    expect(allowed('read', 'full', false, 23 * H)).toEqual({ allowed: true, mode: 'grace' });
    expect(allowed('low', 'full', false, 23 * H)).toEqual({ allowed: true, mode: 'grace' });
    expect(allowed('high', 'full', false, 1)).toMatchObject({
      allowed: false,
      mode: 'grace',
      code: 'ENTITLEMENT_UNAVAILABLE',
    });
    expect(allowed('low', 'read', false, H)).toMatchObject({ code: 'PRODUCT_READ_ONLY' });
    expect(allowed('read', 'none', false, H)).toMatchObject({ code: 'PRODUCT_SUSPENDED' });
  });

  it('after the grace: read-only lock (reads only if the last state allowed them)', () => {
    expect(allowed('read', 'full', false, grace)).toEqual({ allowed: true, mode: 'locked' });
    expect(allowed('read', 'read', false, 48 * H)).toEqual({ allowed: true, mode: 'locked' });
    expect(allowed('read', 'none', false, 48 * H)).toMatchObject({
      allowed: false,
      code: 'ENTITLEMENT_UNAVAILABLE',
    });
    expect(allowed('low', 'full', false, grace)).toMatchObject({
      allowed: false,
      code: 'ENTITLEMENT_UNAVAILABLE',
    });
    expect(allowed('high', 'full', false, grace)).toMatchObject({ allowed: false, mode: 'locked' });
  });

  it('without any lease everything fails closed', () => {
    for (const r of ['read', 'low', 'high'] as const) {
      expect(allowed(r, null, false, Infinity)).toMatchObject({
        allowed: false,
        mode: 'unavailable',
        code: 'ENTITLEMENT_UNAVAILABLE',
      });
    }
  });

  it('classifies route risk: safe methods read, mutations high unless downgraded to low', () => {
    expect(riskFor('GET', undefined)).toBe('read');
    expect(riskFor('head', 'low')).toBe('read');
    expect(riskFor('GET', 'high')).toBe('high');
    expect(riskFor('POST', undefined)).toBe('high');
    expect(riskFor('DELETE', 'low')).toBe('low');
    expect(riskFor('PATCH', 'read')).toBe('high');
  });
});
