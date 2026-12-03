import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { pageQuerySchema } from '@suntek/contracts';
import { ADMIN_ROLES, ADMIN_SECURITY, principal } from '../../http/admin-auth.js';
import { idempotencyHeaders, idempotencyKeyFrom, markReplay } from '../../http/idempotency.js';
import type { AdminRouteDeps } from '../products/routes.js';
import { productKeyParams, productSchema } from '../products/schemas.js';
import {
  activateCatalogBody,
  catalogPageSchema,
  catalogParams,
  catalogSchema,
  uploadCatalogBody,
} from './schemas.js';
import * as service from './service.js';

const tags = ['products'];

export function accessCatalogRoutes(deps: AdminRouteDeps): FastifyPluginAsyncZod {
  const { control, guard } = deps;
  return (app) => {
    app.post(
      '/v1/admin/products/:productKey/access-catalogs',
      {
        onRequest: guard(['super_admin']),
        schema: {
          operationId: 'uploadProductAccessCatalog',
          summary: 'Store a product access catalog (append-only; activate it separately)',
          tags,
          security: ADMIN_SECURITY,
          headers: idempotencyHeaders,
          params: productKeyParams,
          body: uploadCatalogBody,
          response: { 200: catalogSchema, 201: catalogSchema },
        },
      },
      async (req, reply) => {
        const r = await service.uploadCatalog(
          control,
          principal(req),
          req.params.productKey,
          req.body,
          { idempotencyKey: idempotencyKeyFrom(req), requestId: req.id },
        );
        markReplay(reply, r);
        return reply.code(r.status === 201 ? 201 : 200).send(r.body);
      },
    );

    app.get(
      '/v1/admin/products/:productKey/access-catalogs',
      {
        onRequest: guard(ADMIN_ROLES),
        schema: {
          operationId: 'listProductAccessCatalogs',
          summary: 'List product access catalogs, newest first (keyset)',
          tags,
          security: ADMIN_SECURITY,
          params: productKeyParams,
          querystring: pageQuerySchema,
          response: { 200: catalogPageSchema },
        },
      },
      (req) => service.listCatalogs(control, req.params.productKey, req.query),
    );

    app.post(
      '/v1/admin/products/:productKey/access-catalogs/:catalogId/activate',
      {
        onRequest: guard(['super_admin']),
        schema: {
          operationId: 'activateProductAccessCatalog',
          summary: 'Pin an access catalog and register its permission keys',
          tags,
          security: ADMIN_SECURITY,
          headers: idempotencyHeaders,
          params: catalogParams,
          body: activateCatalogBody,
          response: { 200: productSchema },
        },
      },
      async (req, reply) => {
        const r = await service.activateCatalog(control, principal(req), req.params, req.body, {
          idempotencyKey: idempotencyKeyFrom(req),
          requestId: req.id,
        });
        markReplay(reply, r);
        return reply.code(200).send(r.body);
      },
    );
    return Promise.resolve();
  };
}
