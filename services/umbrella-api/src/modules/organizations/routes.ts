import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { pageQuerySchema } from '@suntek/contracts';
import type { ISecretProvider } from '@suntek/crypto-kit';
import { ADMIN_ROLES, ADMIN_SECURITY, principal } from '../../http/admin-auth.js';
import { idempotencyHeaders, idempotencyKeyFrom, markReplay } from '../../http/idempotency.js';
import type { AdminRouteDeps } from '../products/routes.js';
import {
  changeOrganizationStatusBody,
  onboardBody,
  organizationSchema,
  orgIdParams,
  onboardResultSchema,
  organizationDetailSchema,
  organizationPageSchema,
} from './schemas.js';
import * as service from './service.js';
import type { RevocationSink } from './service.js';

const tags = ['organizations'];

export function organizationRoutes(
  deps: AdminRouteDeps & {
    secrets: ISecretProvider | undefined;
    revocations: RevocationSink | undefined;
  },
): FastifyPluginAsyncZod {
  const { control, guard, secrets, revocations } = deps;
  return (app) => {
    app.patch(
      '/v1/admin/organizations/:orgId/status',
      {
        onRequest: guard(['super_admin']),
        schema: {
          operationId: 'changeOrganizationStatus',
          summary: 'Suspend or reactivate an organization (suspension revokes its sessions)',
          tags,
          security: ADMIN_SECURITY,
          headers: idempotencyHeaders,
          params: orgIdParams,
          body: changeOrganizationStatusBody,
          response: { 200: organizationSchema },
        },
      },
      async (req, reply) => {
        const r = await service.changeOrganizationStatus(
          control,
          revocations,
          principal(req),
          req.params.orgId,
          req.body,
          { idempotencyKey: idempotencyKeyFrom(req), requestId: req.id, log: req.log },
        );
        markReplay(reply, r);
        return reply.code(200).send(r.body);
      },
    );

    app.post(
      '/v1/admin/organizations',
      {
        onRequest: guard(['super_admin', 'billing_ops']),
        schema: {
          operationId: 'onboardOrganization',
          tags,
          summary:
            '1-form onboarding: customer, legal entity, organization, branch, owner invite, subscriptions',
          security: ADMIN_SECURITY,
          headers: idempotencyHeaders,
          body: onboardBody,
          response: { 201: onboardResultSchema },
        },
      },
      async (req, reply) => {
        const r = await service.onboardOrganization(control, secrets, principal(req), req.body, {
          idempotencyKey: idempotencyKeyFrom(req),
          requestId: req.id,
        });
        markReplay(reply, r);
        return reply.code(201).send(r.body);
      },
    );

    app.get(
      '/v1/admin/organizations',
      {
        onRequest: guard(ADMIN_ROLES),
        schema: {
          operationId: 'listOrganizations',
          summary: 'List organizations (keyset)',
          tags,
          security: ADMIN_SECURITY,
          querystring: pageQuerySchema,
          response: { 200: organizationPageSchema },
        },
      },
      (req) => service.listOrganizations(control, req.query),
    );

    app.get(
      '/v1/admin/organizations/:orgId',
      {
        onRequest: guard(ADMIN_ROLES),
        schema: {
          operationId: 'getOrganization',
          summary: 'Get an organization with its subscriptions',
          tags,
          security: ADMIN_SECURITY,
          params: z.object({ orgId: z.uuid() }).strict(),
          response: { 200: organizationDetailSchema },
        },
      },
      (req) => service.getOrganization(control, req.params.orgId),
    );
    return Promise.resolve();
  };
}
