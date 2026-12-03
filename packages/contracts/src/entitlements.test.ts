import { describe, expect, it } from 'vitest';
import {
  accessForState,
  entitlementLeaseClaims,
  entitlementResolveRequest,
} from './entitlements.js';

describe('entitlement contracts', () => {
  it('maps every state to access, with maintenance downgrading to read', () => {
    expect(accessForState('trial')).toBe('full');
    expect(accessForState('active')).toBe('full');
    expect(accessForState('grace_period')).toBe('full');
    expect(accessForState('read_only')).toBe('read');
    for (const s of ['suspended', 'deactivated', 'archived_deleted', 'none'] as const) {
      expect(accessForState(s)).toBe('none');
      expect(accessForState(s, { maintenance: true })).toBe('none');
    }
    expect(accessForState('active', { maintenance: true })).toBe('read');
    expect(accessForState('read_only', { maintenance: true })).toBe('read');
  });

  it('validates lease claims and resolve requests strictly', () => {
    const claims = {
      org_id: '8f3c0000-0000-4000-8000-000000000001',
      product_key: 'suntek-hrs',
      state: 'active',
      access: 'full',
      plan_key: 'free',
      modules: ['payroll'],
      quotas: { employees: 50 },
      sub_version: '3',
      legal_hold: false,
      maintenance: false,
    };
    expect(entitlementLeaseClaims.safeParse(claims).success).toBe(true);
    expect(
      entitlementLeaseClaims.safeParse({ ...claims, quotas: { employees: 1.5 } }).success,
    ).toBe(false);
    expect(entitlementLeaseClaims.safeParse({ ...claims, sub_version: '-1' }).success).toBe(false);
    expect(
      entitlementResolveRequest.safeParse({
        organizationId: claims.org_id,
        productKey: 'suntek-hrs',
        x: 1,
      }).success,
    ).toBe(false);
  });
});
