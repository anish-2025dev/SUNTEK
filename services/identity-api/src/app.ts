import type { FastifyInstance } from 'fastify';
import { createServiceApp } from '@suntek/http-kit';
import type { Redis } from '@suntek/redis-kit';
import type { IdentityDeps } from './deps.js';
import { authRoutes } from './modules/auth/routes.js';
import { healthRoutes } from './modules/health/routes.js';
import { oidcRoutes } from './modules/oidc/routes.js';
import { operatorRoutes } from './modules/operator/routes.js';

export interface BuildOptions {
  deps: IdentityDeps;
  redis: Pick<Redis, 'ping'>;
  logLevel: string;
  trustProxy: boolean;
}

export async function buildApp(options: BuildOptions): Promise<FastifyInstance> {
  const app = await createServiceApp({
    title: 'Suntek Identity API',
    version: '0.1.0',
    logLevel: options.logLevel,
    trustProxy: options.trustProxy,
    securitySchemes: {
      identityBearer: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description:
          'ES256 identity access token (audience suntek-identity) bound to a live identity session.',
      },
      operatorCookie: { type: 'apiKey', in: 'cookie', name: '__Host-suntek_op' },
      identityCookie: { type: 'apiKey', in: 'cookie', name: '__Host-suntek_id' },
      organizationCookie: { type: 'apiKey', in: 'cookie', name: '__Host-suntek_org' },
    },
  });
  await app.register(healthRoutes(options.deps.db, options.redis));
  await app.register(operatorRoutes(options.deps));
  await app.register(authRoutes(options.deps));
  await app.register(oidcRoutes(options.deps));
  if (options.deps.settings.APP_ENV !== 'production') {
    app.get('/openapi.json', { schema: { hide: true } }, () => app.swagger());
  }
  return app;
}
