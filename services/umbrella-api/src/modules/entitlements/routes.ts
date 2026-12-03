import type { Kysely } from 'kysely';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError, entitlementResolveRequest } from '@suntek/contracts';
import type { Database } from '@suntek/umbrella-db';
import { resolveSnapshot, signLease, type LeaseIssuer } from './service.js';

export interface EntitlementRouteDeps {
  control: Kysely<Database>;
  /** Absent → resolve fails closed with 503. */
  lease: LeaseIssuer | undefined;
  /** Peer service assertion issuer → the only product key it may resolve. */
  peers: ReadonlyMap<string, string>;
}

const tags = ['internal'];
const SERVICE_SECURITY = [{ serviceAssertion: [] }];

const leaseResponse = z
  .object({
    lease: z
      .string()
      .describe('ES256 JWT, typ suntek-lease+jwt, aud = productKey, sub = organizationId'),
    expiresIn: z.number().int().positive(),
  })
  .strict();

/**
 * Internal, service-to-service only (V4 §10). Callers are product runtimes presenting a peer
 * service assertion; each peer may resolve only its own product (product blast-radius isolation).
 * Never routed by the gateway.
 */
export function entitlementRoutes(deps: EntitlementRouteDeps): FastifyPluginAsyncZod {
  return (app) => {
    app.post(
      '/_internal/v1/entitlements/resolve',
      {
        schema: {
          operationId: 'resolveEntitlement',
          summary: 'Resolve the entitlement snapshot of an organization for the calling product',
          tags,
          security: SERVICE_SECURITY,
          body: entitlementResolveRequest,
          response: { 200: leaseResponse },
        },
      },
      async (req) => {
        const caller = req.serviceAssertion;
        const allowed = caller ? deps.peers.get(caller.issuer) : undefined;
        if (!caller || allowed === undefined) {
          throw new AppError('UNAUTHORIZED', 'A peer service assertion is required');
        }
        if (allowed !== req.body.productKey) {
          throw new AppError('FORBIDDEN', 'A service may resolve only its own product');
        }
        if (!deps.lease) {
          throw new AppError('ENTITLEMENT_UNAVAILABLE', 'Entitlement signing is not configured');
        }
        const claims = await resolveSnapshot(
          deps.control,
          req.body.organizationId,
          req.body.productKey,
        );
        if (!claims) throw new AppError('NOT_FOUND', 'Unknown product');
        return { lease: await signLease(deps.lease, claims), expiresIn: deps.lease.ttlSeconds };
      },
    );

    app.get(
      '/_internal/v1/entitlements/jwks.json',
      {
        config: { serviceAssertion: false },
        schema: {
          operationId: 'entitlementLeaseJwks',
          summary: 'Public keys that verify entitlement leases',
          tags,
          security: [],
          response: {
            200: z.object({ keys: z.array(z.record(z.string(), z.unknown())) }),
          },
        },
      },
      async (_req, reply) => {
        if (!deps.lease) throw new AppError('ENTITLEMENT_UNAVAILABLE', 'Lease keys not configured');
        void reply.header('cache-control', 'public, max-age=300');
        return { keys: [await deps.lease.signer.publicJwk()] };
      },
    );
    return Promise.resolve();
  };
}
