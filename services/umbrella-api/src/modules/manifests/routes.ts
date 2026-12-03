import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { pageQuerySchema } from '@suntek/contracts';
import { ADMIN_ROLES, ADMIN_SECURITY, principal } from '../../http/admin-auth.js';
import { idempotencyHeaders, idempotencyKeyFrom, markReplay } from '../../http/idempotency.js';
import type { AdminRouteDeps } from '../products/routes.js';
import { productKeyParams, productSchema } from '../products/schemas.js';
import {
  activateManifestBody,
  manifestPageSchema,
  manifestParams,
  manifestSchema,
  uploadManifestBody,
} from './schemas.js';
import * as service from './service.js';

const tags = ['products'];

export function manifestRoutes(deps: AdminRouteDeps): FastifyPluginAsyncZod {
  const { control, guard } = deps;
  return (app) => {
    app.post(
      '/v1/admin/products/:productKey/manifests',
      {
        onRequest: guard(['super_admin']),
        schema: {
          operationId: 'uploadProductManifest',
          summary: 'Store a product UI manifest (append-only; activate it separately)',
          tags,
          security: ADMIN_SECURITY,
          headers: idempotencyHeaders,
          params: productKeyParams,
          body: uploadManifestBody,
          response: { 200: manifestSchema, 201: manifestSchema },
        },
      },
      async (req, reply) => {
        const r = await service.uploadManifest(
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
      '/v1/admin/products/:productKey/manifests',
      {
        onRequest: guard(ADMIN_ROLES),
        schema: {
          operationId: 'listProductManifests',
          summary: 'List product UI manifests, newest first (keyset)',
          tags,
          security: ADMIN_SECURITY,
          params: productKeyParams,
          querystring: pageQuerySchema,
          response: { 200: manifestPageSchema },
        },
      },
      (req) => service.listManifests(control, req.params.productKey, req.query),
    );

    app.post(
      '/v1/admin/products/:productKey/manifests/:manifestId/activate',
      {
        onRequest: guard(['super_admin']),
        schema: {
          operationId: 'activateProductManifest',
          summary: 'Pin a manifest: the shell loads this version next',
          tags,
          security: ADMIN_SECURITY,
          headers: idempotencyHeaders,
          params: manifestParams,
          body: activateManifestBody,
          response: { 200: productSchema },
        },
      },
      async (req, reply) => {
        const r = await service.activateManifest(control, principal(req), req.params, req.body, {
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
