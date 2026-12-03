import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Kysely } from 'kysely';
import type { IObjectStore } from '@suntek/object-store';
import type { Database } from '@suntek/umbrella-db';
import { member, type MemberGuard } from '../../http/member-auth.js';
import { agreementContentSchema } from '../agreements/schemas.js';
import {
  acceptAgreementBody,
  acceptanceSchema,
  memberAgreementListSchema,
  memberAgreementParams,
  workspaceSchema,
} from './schemas.js';
import * as service from './service.js';

const tags = ['workspace'];
const security = [{ serviceAssertion: [] }];

export interface MemberRouteDeps {
  tenant: Kysely<Database>;
  guard: MemberGuard;
  objectStore?: IObjectStore | undefined;
}

/** Staff shell routes, reached only through the gateway (`/v1/me/`, shell token audience). */
export function meRoutes(deps: MemberRouteDeps): FastifyPluginAsyncZod {
  const { tenant, guard, objectStore } = deps;
  return (app) => {
    app.get(
      '/v1/me/workspace',
      {
        preHandler: guard,
        schema: {
          operationId: 'getWorkspace',
          summary: 'Organization, member and subscribed products with access and pinned manifests',
          tags,
          security,
          response: { 200: workspaceSchema },
        },
      },
      (req) => service.workspace(tenant, member(req)),
    );

    app.get(
      '/v1/me/agreements',
      {
        preHandler: guard,
        schema: {
          operationId: 'listMemberAgreements',
          summary: 'Published agreements of subscribed products and this organization’s acceptance',
          tags,
          security,
          response: { 200: memberAgreementListSchema },
        },
      },
      (req) => service.listAgreements(tenant, member(req)),
    );

    app.get(
      '/v1/me/agreements/:agreementId/content',
      {
        preHandler: guard,
        schema: {
          operationId: 'getMemberAgreementContent',
          summary: 'Agreement bytes (published or accepted by this organization), hash-verified',
          tags,
          security,
          params: memberAgreementParams,
          response: { 200: agreementContentSchema },
        },
      },
      (req) =>
        service.agreementContent(tenant, objectStore, member(req), req.params.agreementId, req.log),
    );

    app.post(
      '/v1/me/agreements/:agreementId/accept',
      {
        preHandler: guard,
        schema: {
          operationId: 'acceptAgreement',
          summary: 'Accept a published agreement (owner with MFA; idempotent per organization)',
          tags,
          security,
          params: memberAgreementParams,
          body: acceptAgreementBody,
          response: { 200: acceptanceSchema, 201: acceptanceSchema },
        },
      },
      async (req, reply) => {
        const r = await service.acceptAgreement(
          tenant,
          member(req),
          req.params.agreementId,
          req.body,
          { requestId: req.id },
        );
        return reply.code(r.status === 201 ? 201 : 200).send(r.body);
      },
    );
    return Promise.resolve();
  };
}
