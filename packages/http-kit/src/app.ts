import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { REDACT_PATHS } from '@suntek/contracts';
import { registerErrorHandling } from './errors.js';
import { requestIdFrom, securityHeaders, stripClientIdentityHeaders } from './security.js';

export interface ServiceAppOptions {
  title: string;
  version: string;
  logLevel: string;
  trustProxy: boolean;
  bodyLimit?: number;
  /** OpenAPI `components.securitySchemes`. */
  securitySchemes?: Record<
    string,
    | { type: 'http'; scheme: 'bearer'; bearerFormat?: string; description?: string }
    | { type: 'apiKey'; in: 'cookie' | 'header'; name: string; description?: string }
  >;
}

/**
 * Common HTTP baseline for every Suntek service (V4 §9): redacted structured logs, request ids,
 * Zod validation, the standard error envelope, X-Auth-* stripping, security headers and OpenAPI 3.1.
 */
export async function createServiceApp(options: ServiceAppOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: options.logLevel, redact: { paths: REDACT_PATHS, censor: '[REDACTED]' } },
    trustProxy: options.trustProxy,
    bodyLimit: options.bodyLimit ?? 64 * 1024,
    requestIdHeader: false,
    genReqId: (req) => requestIdFrom(req.headers['x-request-id'], () => `req_${randomUUID()}`),
    requestTimeout: 15_000,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerErrorHandling(app);
  stripClientIdentityHeaders(app);
  securityHeaders(app);

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: { title: options.title, version: options.version },
      servers: [{ url: '/' }],
      ...(options.securitySchemes
        ? { components: { securitySchemes: options.securitySchemes } }
        : {}),
    },
    transform: jsonSchemaTransform,
  });
  return app;
}
