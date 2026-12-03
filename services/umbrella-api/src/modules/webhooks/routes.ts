import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { ISecretProvider } from '@suntek/crypto-kit';
import { ADMIN_SECURITY, principal } from '../../http/admin-auth.js';
import { idempotencyHeaders, idempotencyKeyFrom, markReplay } from '../../http/idempotency.js';
import type { AdminRouteDeps } from '../products/routes.js';
import {
  createWebhookBody,
  deliveriesQuery,
  deliveryPageSchema,
  deliveryParams,
  endpointPageSchema,
  endpointParams,
  endpointSchema,
  endpointWithSecretSchema,
  listQuery,
  statusBody,
  versionBody,
} from './schemas.js';
import * as service from './service.js';

const tags = ['webhooks'];

/** Operator webhook management (plan W1–W2, decision A4: super_admin registers and rotates). */
export function webhookRoutes(
  deps: AdminRouteDeps & { secrets: ISecretProvider | undefined; allowPrivateTargets: boolean },
): FastifyPluginAsyncZod {
  const { control, guard, secrets, allowPrivateTargets } = deps;
  const ctx = (req: Parameters<typeof idempotencyKeyFrom>[0]) => ({
    idempotencyKey: idempotencyKeyFrom(req),
    requestId: req.id,
  });
  return (app) => {
    app.post(
      '/v1/admin/webhooks',
      {
        onRequest: guard(['super_admin']),
        schema: {
          operationId: 'createWebhookEndpoint',
          summary: 'Register a webhook endpoint (the signing secret is returned once)',
          tags,
          security: ADMIN_SECURITY,
          headers: idempotencyHeaders,
          body: createWebhookBody,
          response: { 201: endpointWithSecretSchema },
        },
      },
      async (req, reply) => {
        const r = await service.createEndpoint(
          control,
          secrets,
          principal(req),
          req.body,
          ctx(req),
          allowPrivateTargets,
        );
        markReplay(reply, r);
        void reply.header('cache-control', 'no-store');
        return reply.code(201).send(r.body);
      },
    );

    app.get(
      '/v1/admin/webhooks',
      {
        onRequest: guard(['super_admin', 'support_ops', 'auditor']),
        schema: {
          operationId: 'listWebhookEndpoints',
          summary: 'List webhook endpoints of a product (keyset pagination)',
          tags,
          security: ADMIN_SECURITY,
          querystring: listQuery,
          response: { 200: endpointPageSchema },
        },
      },
      (req) =>
        service.listEndpoints(control, req.query.productKey, req.query.limit, req.query.cursor),
    );

    app.post(
      '/v1/admin/webhooks/:endpointId/rotate-secret',
      {
        onRequest: guard(['super_admin']),
        schema: {
          operationId: 'rotateWebhookSecret',
          summary: 'Rotate the signing secret (previous secret valid for 24 h)',
          tags,
          security: ADMIN_SECURITY,
          headers: idempotencyHeaders,
          params: endpointParams,
          body: versionBody,
          response: { 200: endpointWithSecretSchema },
        },
      },
      async (req, reply) => {
        const r = await service.rotateSecret(
          control,
          secrets,
          principal(req),
          req.params.endpointId,
          req.body.expectedVersion,
          ctx(req),
        );
        markReplay(reply, r);
        void reply.header('cache-control', 'no-store');
        return r.body;
      },
    );

    app.patch(
      '/v1/admin/webhooks/:endpointId/status',
      {
        onRequest: guard(['super_admin']),
        schema: {
          operationId: 'setWebhookEndpointStatus',
          summary: 'Enable or disable a webhook endpoint',
          tags,
          security: ADMIN_SECURITY,
          headers: idempotencyHeaders,
          params: endpointParams,
          body: statusBody,
          response: { 200: endpointSchema },
        },
      },
      async (req, reply) => {
        const r = await service.setStatus(
          control,
          principal(req),
          req.params.endpointId,
          req.body,
          ctx(req),
        );
        markReplay(reply, r);
        return r.body;
      },
    );

    app.get(
      '/v1/admin/webhooks/:endpointId/deliveries',
      {
        onRequest: guard(['super_admin', 'support_ops', 'auditor']),
        schema: {
          operationId: 'listWebhookDeliveries',
          summary: 'List deliveries of an endpoint, newest first (keyset pagination)',
          tags,
          security: ADMIN_SECURITY,
          params: endpointParams,
          querystring: deliveriesQuery,
          response: { 200: deliveryPageSchema },
        },
      },
      (req) =>
        service.listDeliveries(control, req.params.endpointId, req.query.limit, req.query.cursor),
    );

    app.post(
      '/v1/admin/webhooks/deliveries/:deliveryId/redeliver',
      {
        onRequest: guard(['super_admin', 'support_ops']),
        schema: {
          operationId: 'redeliverWebhook',
          summary: 'Schedule a dead delivery again',
          tags,
          security: ADMIN_SECURITY,
          headers: idempotencyHeaders,
          params: deliveryParams,
          response: {
            200: z.object({ deliveryId: z.uuid(), status: z.literal('pending') }),
          },
        },
      },
      async (req, reply) => {
        const r = await service.redeliver(control, principal(req), req.params.deliveryId, ctx(req));
        markReplay(reply, r);
        return r.body;
      },
    );
    return Promise.resolve();
  };
}
