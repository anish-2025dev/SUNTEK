import { productAccessCatalog, type ProductAccessCatalog } from '@suntek/contracts';

/**
 * __SHORT__ access catalog (ADR 0014 of SUNTEK): the permission keys and system roles an operator pins in
 * Umbrella. Validated against the strict contract at import, so an inconsistent catalog fails the
 * unit suite and CI before it can be uploaded. Grows module by module; keys are never
 * renamed once published (append-only, retire instead).
 */
export const __SHORT___ACCESS_CATALOG: ProductAccessCatalog = productAccessCatalog.parse({
  schemaVersion: 1,
  productKey: '__PRODUCT_KEY__',
  permissions: [
    { key: 'organization.read', description: 'View branches and organization structure' },
  ],
  roles: [
    {
      key: '__short___viewer',
      displayName: 'HR viewer',
      description: 'Read-only access to HR organization data',
      permissions: ['organization.read'],
    },
  ],
});
