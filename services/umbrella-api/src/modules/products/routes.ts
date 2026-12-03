import type { Kysely } from 'kysely';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { pageQuerySchema } from '@suntek/contracts';
import type { Database } from '@suntek/umbrella-db';
import { ADMIN_ROLES, ADMIN_SECURITY, principal, type AdminGuard } from '../../http/admin-auth.js';
import { idempotencyHeaders, idempotencyKeyFrom, markReplay } from '../../http/idempotency.js';
import {
  changeProductStatusBody,
  createMetricBody,
  createPlanBody,
  createProductBody,
  metricSchema,
  planSchema,
  productKeyParams,
  productPageSchema,
  productSchema,
} from './schemas.js';
import * as service from './service.js';

export interface AdminRouteDeps {
  control: Kysely<Database>;
  guard: AdminGuard;
}

const tags = ['products'];

export function productRoutes(deps: AdminRouteDeps): FastifyPluginAsyncZod {
  const { control, guard } = deps;
  return (app) => {
    app.post(
      '/v1/admin/products',
      {
        onRequest: guard(['super_admin']),
        schema: {
          operationId: 'registerProduct',
          summary: 'Register a product in the catalog',
          tags,
          security: ADMIN_SECURITY,
          headers: idempotencyHeaders,
          body: createProductBody,
          response: { 201: productSchema },
        },
      },
      async (req, reply) => {
        const r = await service.registerProduct(control, principal(req), req.body, {
          idempotencyKey: idempotencyKeyFrom(req),
          requestId: req.id,
        });
        markReplay(reply, r);
        return reply.code(201).send(r.body);
      },
    );

    app.get(
      '/v1/admin/products',
      {
        onRequest: guard(ADMIN_ROLES),
        schema: {
          operationId: 'listProducts',
          summary: 'List products (keyset)',
          tags,
          security: ADMIN_SECURITY,
          querystring: pageQuerySchema,
          response: { 200: productPageSchema },
        },
      },
      (req) => service.listProducts(control, req.query),
    );

    app.get(
      '/v1/admin/products/:productKey',
      {
        onRequest: guard(ADMIN_ROLES),
        schema: {
          operationId: 'getProduct',
          summary: 'Get a product',
          tags,
          security: ADMIN_SECURITY,
          params: productKeyParams,
          response: { 200: productSchema },
        },
      },
      async (req) => service.toProductDto(await service.getProduct(control, req.params.productKey)),
    );

    app.patch(
      '/v1/admin/products/:productKey/status',
      {
        onRequest: guard(['super_admin']),
        schema: {
          operationId: 'changeProductStatus',
          summary: 'Activate, maintain or retire a product',
          tags,
          security: ADMIN_SECURITY,
          headers: idempotencyHeaders,
          params: productKeyParams,
          body: changeProductStatusBody,
          response: { 200: productSchema },
        },
      },
      async (req, reply) => {
        const r = await service.changeProductStatus(
          control,
          principal(req),
          req.params.productKey,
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

    app.post(
      '/v1/admin/products/:productKey/plans',
      {
        onRequest: guard(['super_admin', 'billing_ops']),
        schema: {
          operationId: 'createPlan',
          summary: 'Create a plan',
          tags,
          security: ADMIN_SECURITY,
          headers: idempotencyHeaders,
          params: productKeyParams,
          body: createPlanBody,
          response: { 201: planSchema },
        },
      },
      async (req, reply) => {
        const r = await service.createPlan(
          control,
          principal(req),
          req.params.productKey,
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

    app.get(
      '/v1/admin/products/:productKey/plans',
      {
        onRequest: guard(ADMIN_ROLES),
        schema: {
          operationId: 'listPlans',
          summary: 'List plans of a product',
          tags,
          security: ADMIN_SECURITY,
          params: productKeyParams,
          response: { 200: z.object({ items: z.array(planSchema) }) },
        },
      },
      async (req) => ({ items: await service.listPlans(control, req.params.productKey) }),
    );

    app.post(
      '/v1/admin/products/:productKey/telemetry-metrics',
      {
        onRequest: guard(['super_admin']),
        schema: {
          operationId: 'registerTelemetryMetric',
          summary: 'Allow-list a telemetry metric',
          tags,
          security: ADMIN_SECURITY,
          headers: idempotencyHeaders,
          params: productKeyParams,
          body: createMetricBody,
          response: { 201: metricSchema },
        },
      },
      async (req, reply) => {
        const r = await service.registerMetric(
          control,
          principal(req),
          req.params.productKey,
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
    return Promise.resolve();
  };
}
