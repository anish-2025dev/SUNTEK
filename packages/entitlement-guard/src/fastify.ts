import { AppError, type Risk } from '@suntek/contracts';
import type { EntitlementGuard } from './guard.js';
import { riskFor } from './policy.js';

/** The subset of a Fastify request the hook needs (keeps this package free of a Fastify dependency). */
export interface GuardedRequest {
  method: string;
  routeOptions: { config: { risk?: Risk } };
}

/**
 * Builds a `preHandler` hook: resolves the organization from the verified request context (never from
 * client input alone), classifies the route's risk and enforces the decision. A missing organization
 * fails closed.
 */
export function entitlementHook<R extends GuardedRequest>(
  guard: EntitlementGuard,
  organizationOf: (req: R) => string | null,
): (req: R) => Promise<void> {
  return async (req) => {
    const organizationId = organizationOf(req);
    if (!organizationId) throw new AppError('FORBIDDEN', 'No organization context');
    await guard.enforce(organizationId, riskFor(req.method, req.routeOptions.config.risk));
  };
}
