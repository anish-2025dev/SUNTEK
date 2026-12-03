import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { pageQuerySchema } from '@suntek/contracts';
import { ADMIN_ROLES, ADMIN_SECURITY, principal } from '../../http/admin-auth.js';
import { idempotencyHeaders, idempotencyKeyFrom, markReplay } from '../../http/idempotency.js';
import type { AdminRouteDeps } from '../products/routes.js';
import {
  changeStateBody,
  historyPageSchema,
  legalHoldBody,
  maintenanceBody,
  newSubscriptionSchema,
  stateChangeResultSchema,
  subscriptionParams,
  subscriptionSchema,
} from './schemas.js';
import * as service from './service.js';

const tags = ['subscriptions'];

export function subscriptionRoutes(deps: AdminRouteDeps): FastifyPluginAsyncZod {
  const { control, guard } = deps;
  return (app) => {
    app.post(
      '/v1/admin/organizations/:orgId/subscriptions',
      {
        onRequest: guard(['super_admin', 'billing_ops']),
        schema: {
          operationId: 'addSubscription',
          summary: 'Subscribe an organization to a product',
          tags,
          security: ADMIN_SECURITY,
          headers: idempotencyHeaders,
          params: z.object({ orgId: z.uuid() }).strict(),
          body: newSubscriptionSchema,
          response: { 201: subscriptionSchema },
        },
      },
      async (req, reply) => {
        const r = await service.addSubscription(
          control,
          principal(req),
          req.params.orgId,
          req.body,
          {
            idempotencyKey: idempotencyKeyFrom(req),
            requestId: req.id,
          },
        );
        markReplay(reply, r);
        return reply.code(201).send(r.body);
      },
    );

    app.patch(
      '/v1/admin/organizations/:orgId/subscriptions/:productKey/state',
      {
        // The state machine narrows further: billing_ops is commercial-only and cannot deactivate.
        onRequest: guard(['super_admin', 'billing_ops']),
        schema: {
          operationId: 'changeSubscriptionState',
          tags,
          summary: 'Single-toggle subscription state change',
          security: ADMIN_SECURITY,
          headers: idempotencyHeaders,
          params: subscriptionParams,
          body: changeStateBody,
          response: { 200: stateChangeResultSchema },
        },
      },
      async (req, reply) => {
        const r = await service.changeSubscriptionState(
          control,
          principal(req),
          req.params,
          req.body,
          {
            idempotencyKey: idempotencyKeyFrom(req),
            requestId: req.id,
          },
        );
        markReplay(reply, r);
        return reply.code(200).send(r.body);
      },
    );

    app.patch(
      '/v1/admin/organizations/:orgId/subscriptions/:productKey/legal-hold',
      {
        onRequest: guard(['super_admin']),
        schema: {
          operationId: 'setLegalHold',
          summary: 'Enable or release a legal hold',
          tags,
          security: ADMIN_SECURITY,
          headers: idempotencyHeaders,
          params: subscriptionParams,
          body: legalHoldBody,
          response: { 200: subscriptionSchema },
        },
      },
      async (req, reply) => {
        const r = await service.setLegalHold(control, principal(req), req.params, req.body, {
          idempotencyKey: idempotencyKeyFrom(req),
          requestId: req.id,
        });
        markReplay(reply, r);
        return reply.code(200).send(r.body);
      },
    );

    app.patch(
      '/v1/admin/organizations/:orgId/subscriptions/:productKey/maintenance',
      {
        onRequest: guard(['super_admin']),
        schema: {
          operationId: 'setSubscriptionMaintenance',
          summary: 'Start or end a maintenance window for one organization',
          tags,
          security: ADMIN_SECURITY,
          headers: idempotencyHeaders,
          params: subscriptionParams,
          body: maintenanceBody,
          response: { 200: subscriptionSchema },
        },
      },
      async (req, reply) => {
        const r = await service.setMaintenance(control, principal(req), req.params, req.body, {
          idempotencyKey: idempotencyKeyFrom(req),
          requestId: req.id,
        });
        markReplay(reply, r);
        return reply.code(200).send(r.body);
      },
    );

    app.get(
      '/v1/admin/organizations/:orgId/subscriptions/:productKey/history',
      {
        onRequest: guard(ADMIN_ROLES),
        schema: {
          operationId: 'listSubscriptionHistory',
          summary: 'Subscription state history (keyset)',
          tags,
          security: ADMIN_SECURITY,
          params: subscriptionParams,
          querystring: pageQuerySchema,
          response: { 200: historyPageSchema },
        },
      },
      (req) => service.listSubscriptionHistory(control, req.params, req.query),
    );
    return Promise.resolve();
  };
}
