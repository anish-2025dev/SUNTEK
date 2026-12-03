import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { pageQuerySchema } from '@suntek/contracts';
import type { IObjectStore } from '@suntek/object-store';
import { ADMIN_ROLES, ADMIN_SECURITY, principal } from '../../http/admin-auth.js';
import { idempotencyHeaders, idempotencyKeyFrom, markReplay } from '../../http/idempotency.js';
import type { AdminRouteDeps } from '../products/routes.js';
import { productKeyParams } from '../products/schemas.js';
import {
  agreementContentSchema,
  agreementPageSchema,
  agreementParams,
  agreementSchema,
  createAgreementBody,
} from './schemas.js';
import * as service from './service.js';

const tags = ['agreements'];
/** Route-specific limit: base64 of a 640 KiB agreement plus JSON framing (gateway caps at 1 MiB). */
export const AGREEMENT_BODY_LIMIT = 1024 * 1024;

export interface AgreementRouteDeps extends AdminRouteDeps {
  objectStore?: IObjectStore | undefined;
}

export function agreementRoutes(deps: AgreementRouteDeps): FastifyPluginAsyncZod {
  const { control, guard, objectStore } = deps;
  return (app) => {
    app.post(
      '/v1/admin/products/:productKey/agreements',
      {
        onRequest: guard(['super_admin']),
        bodyLimit: AGREEMENT_BODY_LIMIT,
        schema: {
          operationId: 'createAgreementDraft',
          summary: 'Upload a new agreement version as a draft (immutable, content-addressed bytes)',
          tags,
          security: ADMIN_SECURITY,
          headers: idempotencyHeaders,
          params: productKeyParams,
          body: createAgreementBody,
          response: { 200: agreementSchema, 201: agreementSchema },
        },
      },
      async (req, reply) => {
        const r = await service.createDraft(
          control,
          objectStore,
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
      '/v1/admin/products/:productKey/agreements',
      {
        onRequest: guard(ADMIN_ROLES),
        schema: {
          operationId: 'listAgreements',
          summary: 'List agreement versions, newest first (keyset)',
          tags,
          security: ADMIN_SECURITY,
          params: productKeyParams,
          querystring: pageQuerySchema,
          response: { 200: agreementPageSchema },
        },
      },
      (req) => service.listAgreements(control, req.params.productKey, req.query),
    );

    app.post(
      '/v1/admin/products/:productKey/agreements/:agreementId/publish',
      {
        onRequest: guard(['super_admin']),
        schema: {
          operationId: 'publishAgreement',
          summary: 'Publish a draft; retires the previous version and re-opens the acceptance gate',
          tags,
          security: ADMIN_SECURITY,
          headers: idempotencyHeaders,
          params: agreementParams,
          response: { 200: agreementSchema },
        },
      },
      async (req, reply) => {
        const r = await service.publishAgreement(control, objectStore, principal(req), req.params, {
          idempotencyKey: idempotencyKeyFrom(req),
          requestId: req.id,
        });
        markReplay(reply, r);
        return reply.code(200).send(r.body);
      },
    );

    app.get(
      '/v1/admin/products/:productKey/agreements/:agreementId/content',
      {
        onRequest: guard(ADMIN_ROLES),
        schema: {
          operationId: 'getAgreementContent',
          summary: 'Agreement bytes, re-verified against the recorded SHA-256',
          tags,
          security: ADMIN_SECURITY,
          params: agreementParams,
          response: { 200: agreementContentSchema },
        },
      },
      (req) => service.agreementContentForOperator(control, objectStore, req.params, req.log),
    );
    return Promise.resolve();
  };
}
