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
import type { AppConfig } from './config.js';
import type { Databases } from './db/database.js';
import { registerErrorHandling } from './http/errors.js';
import { requestIdFrom, securityHeaders, stripClientIdentityHeaders } from './http/security.js';
import { healthRoutes } from './modules/health/routes.js';

export interface AppDeps {
  config: Pick<AppConfig, 'LOG_LEVEL' | 'TRUST_PROXY' | 'APP_ENV'>;
  dbs: Pick<Databases, 'control' | 'tenant'>;
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: deps.config.LOG_LEVEL,
      redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    },
    trustProxy: deps.config.TRUST_PROXY,
    bodyLimit: 64 * 1024,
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
      info: { title: 'Suntek Umbrella API', version: '0.1.0' },
      servers: [{ url: '/' }],
    },
    transform: jsonSchemaTransform,
  });

  await app.register(healthRoutes(deps.dbs));

  if (deps.config.APP_ENV !== 'production') {
    app.get('/openapi.json', { schema: { hide: true } }, () => app.swagger());
  }
  return app;
}
