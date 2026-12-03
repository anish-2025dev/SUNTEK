import { AppError, hasPermission, type AccessContext, type Risk } from '@suntek/contracts';
import type { AccessPrincipal, AccessResolver } from './resolver.js';

/** The subset of a Fastify request the hook needs (no Fastify dependency here). */
export interface AccessRequest {
  method: string;
  routeOptions: { config: { risk?: Risk } };
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Same classification as the entitlement guard (plan E5): mutations are `high` unless `low`. */
export function riskOf(method: string, declared: Risk | undefined): Risk {
  if (SAFE_METHODS.has(method.toUpperCase())) return declared === 'high' ? 'high' : 'read';
  return declared === 'low' ? 'low' : 'high';
}

/**
 * Builds a `preHandler` hook that resolves the caller's access from the verified assertion and
 * stores it on the request. A missing principal fails closed (401).
 */
export function accessHook<R extends AccessRequest>(
  resolver: AccessResolver,
  principalOf: (req: R) => AccessPrincipal | null,
  store: (req: R, ctx: AccessContext) => void,
): (req: R) => Promise<void> {
  return async (req) => {
    const p = principalOf(req);
    if (!p) throw new AppError('UNAUTHORIZED', 'Member context required');
    store(req, await resolver.resolve(p, riskOf(req.method, req.routeOptions.config.risk)));
  };
}

/**
 * Throws 403 unless `ctx` holds `key` (organization-wide, or for `branchId` when given). Products
 * call it in the service layer for every protected action; UI hiding is never enough.
 */
export function requirePermission(ctx: AccessContext, key: string, branchId?: string): void {
  if (!hasPermission(ctx, key, branchId)) {
    throw new AppError('FORBIDDEN', 'You do not have permission to do this', {
      details: { permission: key },
    });
  }
}
