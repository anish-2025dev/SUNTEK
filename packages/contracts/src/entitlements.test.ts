import { describe, expect, it } from 'vitest';
import {
  accessForState,
  denialCodes,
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

  it('caps access for a pending agreement (read) and a suspended organization (none)', () => {
    expect(accessForState('active', { agreementPending: true })).toBe('read');
    expect(accessForState('suspended', { agreementPending: true })).toBe('none');
    expect(accessForState('active', { orgActive: false })).toBe('none');
    expect(accessForState('read_only', { orgActive: false })).toBe('none');
    expect(accessForState('active', { orgActive: true })).toBe('full');
  });

  it('picks the most specific denial code', () => {
    const base = {
      access: 'full',
      maintenance: false,
      org_active: true,
      agreement_pending: false,
    } as const;
    expect(denialCodes(base)).toEqual({ all: null, write: null });
    expect(denialCodes({ ...base, access: 'read' })).toEqual({
      all: null,
      write: 'PRODUCT_READ_ONLY',
    });
    expect(denialCodes({ ...base, access: 'read', agreement_pending: true }).write).toBe(
      'AGREEMENT_PENDING',
    );
    expect(
      denialCodes({ ...base, access: 'read', agreement_pending: true, maintenance: true }).write,
    ).toBe('MAINTENANCE_MODE');
    expect(denialCodes({ ...base, access: 'none', maintenance: true })).toEqual({
      all: 'PRODUCT_SUSPENDED',
      write: 'PRODUCT_SUSPENDED',
    });
    expect(denialCodes({ ...base, access: 'none', org_active: false })).toEqual({
      all: 'ORGANIZATION_SUSPENDED',
      write: 'ORGANIZATION_SUSPENDED',
    });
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
    // Leases from issuers before Sprint 4 lack the new claims: safe defaults apply.
    expect(entitlementLeaseClaims.parse(claims)).toMatchObject({
      org_active: true,
      agreement_pending: false,
    });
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
