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
import type { ISecretProvider } from '@suntek/crypto-kit';
import { createAdminGuard, type AdminAuthOptions } from './http/admin-auth.js';
import { auditRoutes } from './modules/audit/routes.js';
import { healthRoutes } from './modules/health/routes.js';
import { organizationRoutes } from './modules/organizations/routes.js';
import { productRoutes } from './modules/products/routes.js';
import { subscriptionRoutes } from './modules/subscriptions/routes.js';

export interface AppDeps {
  config: Pick<AppConfig, 'LOG_LEVEL' | 'TRUST_PROXY' | 'APP_ENV'>;
  dbs: Pick<Databases, 'control' | 'tenant'>;
  /** Operator token verification. Absent → every operator route fails closed with 401. */
  adminAuth?: AdminAuthOptions | undefined;
  /** Field encryption keys. Absent → PII-writing routes fail closed with 503. */
  secrets?: ISecretProvider | undefined;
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

  app.decorateRequest('admin', null);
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
      components: {
        securitySchemes: {
          adminBearer: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
            description:
              'ES256 operator access token (audience umbrella-console) bound to an MFA-verified session.',
          },
        },
      },
    },
    transform: jsonSchemaTransform,
  });

  await app.register(healthRoutes(deps.dbs));
  const adminDeps = {
    control: deps.dbs.control,
    guard: createAdminGuard(deps.dbs.control, deps.adminAuth),
  };
  await app.register(productRoutes(adminDeps));
  await app.register(organizationRoutes({ ...adminDeps, secrets: deps.secrets }));
  await app.register(subscriptionRoutes(adminDeps));
  await app.register(auditRoutes(adminDeps));

  if (deps.config.APP_ENV !== 'production') {
    app.get('/openapi.json', { schema: { hide: true } }, () => app.swagger());
  }
  return app;
}
