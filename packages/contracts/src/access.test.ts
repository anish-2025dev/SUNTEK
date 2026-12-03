import { describe, expect, it } from 'vitest';
import {
  accessContext,
  branchScope,
  hasPermission,
  namespacedPermission,
  productAccessCatalog,
  type AccessContext,
} from './access.js';

const catalog = {
  schemaVersion: 1,
  productKey: 'suntek-hrs',
  permissions: [
    { key: 'employees.read', description: 'Read employees' },
    { key: 'payroll.manage', description: 'Prepare payroll' },
    { key: 'payroll.approve', description: 'Approve payroll', ownerOnly: true },
  ],
  roles: [
    { key: 'hr_manager', displayName: 'HR manager', permissions: ['employees.read'] },
    {
      key: 'payroll_manager',
      displayName: 'Payroll manager',
      permissions: ['employees.read', 'payroll.manage'],
      mfaRequired: true,
    },
    {
      key: 'payroll_approver',
      displayName: 'Payroll approver',
      permissions: ['payroll.approve'],
      ownerOnly: true,
    },
  ],
};

const issues = (input: unknown) =>
  productAccessCatalog
    .safeParse(input)
    .error?.issues.map((i) => `${i.path.join('.')}: ${i.message}`) ?? [];

describe('product access catalog', () => {
  it('accepts a consistent catalog and fills defaults', () => {
    const c = productAccessCatalog.parse(catalog);
    expect(c.permissions[0]?.ownerOnly).toBe(false);
    expect(c.roles[0]?.mfaRequired).toBe(false);
    expect(c.roles[1]?.mfaRequired).toBe(true);
  });

  it('rejects unknown and duplicate permissions, duplicate roles and unknown fields', () => {
    expect(
      issues({
        ...catalog,
        roles: [{ key: 'x_role', displayName: 'Xr', permissions: ['nope.read'] }],
      }),
    ).toEqual(['roles.0.permissions.0: unknown permission']);
    expect(
      issues({
        ...catalog,
        permissions: [...catalog.permissions, { key: 'employees.read', description: 'Dup' }],
      }),
    ).toEqual(['permissions.3.key: duplicate permission']);
    expect(issues({ ...catalog, roles: [catalog.roles[0], catalog.roles[0]] })).toEqual([
      'roles.1.key: duplicate role',
    ]);
    expect(issues({ ...catalog, extra: true }).length).toBe(1);
    expect(issues({ ...catalog, productKey: 'Bad Key' }).length).toBe(1);
  });

  it('requires roles holding owner-only permissions to be owner-only themselves', () => {
    expect(
      issues({
        ...catalog,
        roles: [{ key: 'sneaky', displayName: 'Sneaky', permissions: ['payroll.approve'] }],
      }),
    ).toEqual(['roles.0.ownerOnly: a role holding an owner-only permission must be ownerOnly']);
  });

  it('namespaces permission keys per product', () => {
    expect(namespacedPermission('suntek-hrs', 'payroll.approve')).toBe(
      'suntek-hrs:payroll.approve',
    );
  });
});

describe('permission evaluation', () => {
  const branchA = '0195d3a0-0000-7000-8000-00000000000a';
  const branchB = '0195d3a0-0000-7000-8000-00000000000b';
  const ctx: AccessContext = accessContext.parse({
    organizationId: '0195d3a0-0000-7000-8000-000000000001',
    membershipId: '0195d3a0-0000-7000-8000-000000000002',
    membershipVersion: 3,
    isOwner: false,
    isAdmin: false,
    catalogId: null,
    roles: [{ key: 'hr_manager', branchId: branchA }],
    permissions: [
      { key: 'employees.read', branchIds: [branchA] },
      { key: 'holidays.read', branchIds: null },
    ],
  });

  it('allows org-wide grants anywhere and branch grants only in their branches', () => {
    expect(hasPermission(ctx, 'holidays.read')).toBe(true);
    expect(hasPermission(ctx, 'holidays.read', branchB)).toBe(true);
    expect(hasPermission(ctx, 'employees.read', branchA)).toBe(true);
    expect(hasPermission(ctx, 'employees.read', branchB)).toBe(false);
    // A branch-scoped grant never covers organization-wide records (S2 P0A-01).
    expect(hasPermission(ctx, 'employees.read')).toBe(false);
    expect(hasPermission(ctx, 'payroll.approve')).toBe(false);
  });

  it('reports list scopes: null = org-wide, [] = none', () => {
    expect(branchScope(ctx, 'holidays.read')).toBeNull();
    expect(branchScope(ctx, 'employees.read')).toEqual([branchA]);
    expect(branchScope(ctx, 'payroll.read')).toEqual([]);
  });
});
