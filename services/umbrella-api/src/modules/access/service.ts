import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import {
  accessContext,
  AppError,
  type AccessContext,
  type AccessResolveRequest,
} from '@suntek/contracts';
import { withTenant } from '@suntek/tenant-db';
import type { Database } from '@suntek/umbrella-db';
import { ensureSystemRoles } from './materialize.js';

export interface AccessDbs {
  control: Kysely<Database>;
  tenant: Kysely<Database>;
}

/**
 * Resolves what one member may do in the calling product (plan sprint-5 A3). The session must be
 * live and belong to the assertion's subject; the token's membership version must be current
 * (409 VERSION_CONFLICT otherwise, so the client refreshes). Owners hold every catalog permission,
 * admins every non-owner-only one, other members the union of their unexpired, unretired role
 * grants, organization-wide or per branch. Owner-only roles count only for owners.
 */
export async function resolveAccess(
  dbs: AccessDbs,
  productKey: string,
  req: AccessResolveRequest,
): Promise<AccessContext> {
  const product = await dbs.control
    .selectFrom('umbrella.products')
    .select(['product_id', 'product_key', 'active_access_catalog_id'])
    .where('product_key', '=', productKey)
    .executeTakeFirst();
  if (!product) throw new AppError('NOT_FOUND', 'Unknown product');
  const catalog = await ensureSystemRoles(dbs.control, req.organizationId, product);
  const prefix = `${productKey}:`;
  const live = new Set((catalog?.permissions ?? []).map((p) => p.key));
  const ownerOnly = new Set(
    (catalog?.permissions ?? []).filter((p) => p.ownerOnly).map((p) => p.key),
  );

  return withTenant(dbs.tenant, req.organizationId, async (trx) => {
    const m = await trx
      .selectFrom('umbrella.member_session_context as s')
      .innerJoin('umbrella.organization_memberships as m', 'm.membership_id', 's.membership_id')
      .innerJoin('umbrella.organizations as o', 'o.organization_id', 'm.organization_id')
      .select([
        'm.membership_id',
        'm.is_owner',
        'm.is_admin',
        'm.status',
        'm.membership_version',
        's.identity_status',
        'o.status as org_status',
      ])
      .where('s.sid', '=', req.sid)
      .where('s.issuer_subject', '=', req.subject)
      .executeTakeFirst();
    if (m?.identity_status !== 'active' || m.status !== 'active') {
      throw new AppError('UNAUTHORIZED', 'Session or membership is no longer valid');
    }
    if (m.org_status !== 'active') {
      throw new AppError('ORGANIZATION_SUSPENDED', 'This organization is suspended');
    }
    const current = Number(m.membership_version);
    if (current !== req.membershipVersion) {
      throw new AppError('VERSION_CONFLICT', 'Membership changed; refresh the session', {
        details: { currentVersion: current },
      });
    }
    const grants = await trx
      .selectFrom('umbrella.membership_roles as mr')
      .innerJoin('umbrella.roles as r', 'r.role_id', 'mr.role_id')
      .select(['mr.role_id', 'mr.branch_id', 'r.role_key', 'r.owner_only'])
      .where('mr.organization_id', '=', req.organizationId)
      .where('mr.product_id', '=', product.product_id)
      .where('mr.membership_id', '=', m.membership_id)
      .where('r.retired_at', 'is', null)
      .where((eb) =>
        eb.or([eb('mr.expires_at', 'is', null), eb('mr.expires_at', '>', sql<Date>`now()`)]),
      )
      .orderBy('r.role_key')
      .execute();
    const effective = grants.filter((g) => m.is_owner || !g.owner_only);

    // key → null (organization-wide) or the set of branches.
    const scope = new Map<string, Set<string> | null>();
    const grant = (key: string, branchId: string | null) => {
      if (!live.has(key)) return; // dropped from the active catalog
      if (ownerOnly.has(key) && !m.is_owner) return;
      if (branchId === null) {
        scope.set(key, null);
        return;
      }
      const s = scope.get(key);
      if (s === null) return;
      if (s) s.add(branchId);
      else scope.set(key, new Set([branchId]));
    };
    if (m.is_owner || m.is_admin) {
      for (const k of live) grant(k, null);
    }
    if (effective.length > 0) {
      const perms = await trx
        .selectFrom('umbrella.role_permissions')
        .select(['role_id', 'permission_key'])
        .where('organization_id', '=', req.organizationId)
        .where(
          'role_id',
          'in',
          effective.map((g) => g.role_id),
        )
        .execute();
      for (const g of effective) {
        for (const p of perms) {
          if (p.role_id === g.role_id && p.permission_key.startsWith(prefix)) {
            grant(p.permission_key.slice(prefix.length), g.branch_id);
          }
        }
      }
    }
    return accessContext.parse({
      organizationId: req.organizationId,
      membershipId: m.membership_id,
      membershipVersion: current,
      isOwner: m.is_owner,
      isAdmin: m.is_admin,
      catalogId: product.active_access_catalog_id,
      roles: effective.map((g) => ({ key: g.role_key, branchId: g.branch_id })),
      permissions: [...scope.entries()]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, s]) => ({ key, branchIds: s === null ? null : [...s].sort() })),
    });
  });
}
