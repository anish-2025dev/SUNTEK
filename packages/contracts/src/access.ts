import { z } from 'zod';

/**
 * Product access catalogs and access-context resolution (plan sprint-5 A2/A3). A product declares
 * its permission keys and system role templates; an operator pins the catalog in Umbrella, which
 * owns all RBAC data (V4 §4). Products never receive permission arrays in tokens (V4 §8): they
 * resolve a member's access per `membership_version` and cache it. Browser-safe (no Node built-ins).
 */
const productKey = z.string().regex(/^[a-z][a-z0-9-]{1,47}$/);
/** Product-local permission key, e.g. `payroll.approve`. Stored namespaced as `<productKey>:<key>`. */
export const permissionKey = z
  .string()
  .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){0,3}$/)
  .max(63);
/** Product-local role key, e.g. `payroll_manager`. */
export const roleKey = z.string().regex(/^[a-z][a-z0-9_]{1,47}$/);

export const accessCatalogPermission = z
  .object({
    key: permissionKey,
    description: z.string().trim().min(3).max(200),
    /** Only organization owners ever hold it (e.g. approving payroll). */
    ownerOnly: z.boolean().default(false),
  })
  .strict();

export const accessCatalogRole = z
  .object({
    key: roleKey,
    displayName: z.string().trim().min(2).max(60),
    description: z.string().trim().max(200).optional(),
    permissions: z.array(permissionKey).max(200),
    /** Members holding it must sign in with a second factor (Q-8). */
    mfaRequired: z.boolean().default(false),
    /** Grantable to owners only; required when the role holds an owner-only permission. */
    ownerOnly: z.boolean().default(false),
  })
  .strict();

export const productAccessCatalog = z
  .object({
    schemaVersion: z.literal(1),
    productKey,
    permissions: z.array(accessCatalogPermission).min(1).max(200),
    roles: z.array(accessCatalogRole).min(1).max(50),
  })
  .strict()
  .superRefine((c, ctx) => {
    const perms = new Map<string, boolean>();
    c.permissions.forEach((p, i) => {
      if (perms.has(p.key)) {
        ctx.addIssue({
          code: 'custom',
          message: 'duplicate permission',
          path: ['permissions', i, 'key'],
        });
      }
      perms.set(p.key, p.ownerOnly);
    });
    const roles = new Set<string>();
    c.roles.forEach((r, i) => {
      if (roles.has(r.key)) {
        ctx.addIssue({ code: 'custom', message: 'duplicate role', path: ['roles', i, 'key'] });
      }
      roles.add(r.key);
      const seen = new Set<string>();
      r.permissions.forEach((k, j) => {
        if (!perms.has(k)) {
          ctx.addIssue({
            code: 'custom',
            message: 'unknown permission',
            path: ['roles', i, 'permissions', j],
          });
        }
        if (seen.has(k)) {
          ctx.addIssue({
            code: 'custom',
            message: 'duplicate permission',
            path: ['roles', i, 'permissions', j],
          });
        }
        seen.add(k);
        if (perms.get(k) === true && !r.ownerOnly) {
          ctx.addIssue({
            code: 'custom',
            message: 'a role holding an owner-only permission must be ownerOnly',
            path: ['roles', i, 'ownerOnly'],
          });
        }
      });
    });
  });
export type ProductAccessCatalog = z.infer<typeof productAccessCatalog>;

/** Namespaced permission key as stored in `umbrella.permissions`. */
export function namespacedPermission(product: string, key: string): string {
  return `${product}:${key}`;
}

/** Request a product sends to `POST /_internal/v1/access/resolve` (the product comes from the peer). */
export const accessResolveRequest = z
  .object({
    organizationId: z.uuid(),
    /** Opaque subject, session and membership version from the verified gateway assertion. */
    subject: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
    sid: z.uuid(),
    membershipVersion: z.number().int().positive(),
  })
  .strict();
export type AccessResolveRequest = z.infer<typeof accessResolveRequest>;

/** A permission and where it applies: `branchIds: null` means organization-wide. */
export const grantedPermission = z
  .object({
    key: permissionKey,
    branchIds: z.array(z.uuid()).max(500).nullable(),
  })
  .strict();
export type GrantedPermission = z.infer<typeof grantedPermission>;

export const accessContext = z
  .object({
    organizationId: z.uuid(),
    membershipId: z.uuid(),
    membershipVersion: z.number().int().positive(),
    isOwner: z.boolean(),
    isAdmin: z.boolean(),
    /** Active catalog the permissions were evaluated against (cache diagnostics). */
    catalogId: z.uuid().nullable(),
    roles: z.array(z.object({ key: roleKey, branchId: z.uuid().nullable() }).strict()).max(200),
    permissions: z.array(grantedPermission).max(200),
  })
  .strict();
export type AccessContext = z.infer<typeof accessContext>;

/**
 * Whether `ctx` holds `key`. Without `branchId` the permission must be organization-wide; with one,
 * an organization-wide grant or a grant for that branch both count. Unknown keys are denied.
 */
export function hasPermission(ctx: AccessContext, key: string, branchId?: string): boolean {
  const p = ctx.permissions.find((x) => x.key === key);
  if (!p) return false;
  if (p.branchIds === null) return true;
  return branchId !== undefined && p.branchIds.includes(branchId);
}

/**
 * Branch scope of a permission for list queries: `null` = organization-wide, `[]` = none, else the
 * branches the member may see. Callers must treat branchless (org-wide) records as visible only to
 * organization-wide scope (S2 P0A-01/P0A-11).
 */
export function branchScope(ctx: AccessContext, key: string): string[] | null {
  const p = ctx.permissions.find((x) => x.key === key);
  if (!p) return [];
  return p.branchIds === null ? null : [...p.branchIds];
}
