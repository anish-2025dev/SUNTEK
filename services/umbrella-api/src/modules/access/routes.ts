import type { Kysely } from 'kysely';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { accessContext, accessResolveRequest, pageQuerySchema } from '@suntek/contracts';
import type { ISecretProvider } from '@suntek/crypto-kit';
import type { Database } from '@suntek/umbrella-db';
import {
  internalBranchPageSchema,
  orgParams,
  provisionMemberBody,
  provisionMemberResponse,
} from './internal-schemas.js';
import { listBranchesForPeer, provisionMemberForPeer } from './internal-service.js';
import { peerProduct } from './peer.js';
import { resolveAccess } from './service.js';

export interface AccessRouteDeps {
  control: Kysely<Database>;
  tenant: Kysely<Database>;
  /** Peer service assertion issuer → the product key it speaks for. */
  peers: ReadonlyMap<string, string>;
  secrets: ISecretProvider | undefined;
}

const tags = ['internal'];
const SERVICE_SECURITY = [{ serviceAssertion: [] }];

/** Internal, service-to-service only. Never routed by the gateway (plan sprint-5 A3). */
export function accessRoutes(deps: AccessRouteDeps): FastifyPluginAsyncZod {
  return (app) => {
    app.post(
      '/_internal/v1/access/resolve',
      {
        schema: {
          operationId: 'resolveAccess',
          summary: "Resolve a member's roles and permissions in the calling product",
          tags,
          security: SERVICE_SECURITY,
          body: accessResolveRequest,
          response: { 200: accessContext },
        },
      },
      (req) => resolveAccess(deps, peerProduct(req, deps.peers), req.body),
    );

    app.get(
      '/_internal/v1/orgs/:orgId/branches',
      {
        schema: {
          operationId: 'listBranchesForProduct',
          summary: 'Branches of an organization subscribed to the calling product (keyset)',
          tags,
          security: SERVICE_SECURITY,
          params: orgParams,
          querystring: pageQuerySchema,
          response: { 200: internalBranchPageSchema },
        },
      },
      (req) => listBranchesForPeer(deps, peerProduct(req, deps.peers), req.params.orgId, req.query),
    );

    app.post(
      '/_internal/v1/members/provision',
      {
        schema: {
          operationId: 'provisionMemberForProduct',
          summary: 'Provision a phone member with self-service roles of the calling product',
          tags,
          security: SERVICE_SECURITY,
          body: provisionMemberBody,
          response: { 200: provisionMemberResponse },
        },
      },
      (req) => provisionMemberForPeer(deps, peerProduct(req, deps.peers), req.body, req.id),
    );
    return Promise.resolve();
  };
}
