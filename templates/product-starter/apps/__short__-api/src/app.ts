import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { AppError } from '@suntek/contracts';
import { captureRawBody, createServiceApp } from '@suntek/http-kit';
import type { Database } from '@__PRODUCT_KEY__/__short__-db';
import { registerPipeline, type PipelineDeps } from './http/pipeline.js';
import { branchRoutes } from './modules/branches/routes.js';
import { meRoutes } from './modules/me/routes.js';
import { umbrellaRoutes, type DependencyProbe } from './modules/umbrella/routes.js';

export const API_VERSION = '0.1.0';

export interface AppDeps extends PipelineDeps {
  config: { LOG_LEVEL: string; TRUST_PROXY: boolean; PRODUCT_KEY: string };
  /** `__short___app` pool: every query runs inside `withTenant`. */
  db: Kysely<Database>;
  /** Bounded dependency probes for readiness and `/_umbrella/health`. */
  probes: readonly DependencyProbe[];
}

const statusSchema = z.object({ status: z.literal('ok') }).strict();

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = await createServiceApp({
    title: '__PRODUCT_NAME__ API',
    version: API_VERSION,
    logLevel: deps.config.LOG_LEVEL,
    trustProxy: deps.config.TRUST_PROXY,
    securitySchemes: {
      gatewayAssertion: {
        type: 'apiKey',
        in: 'header',
        name: 'x-service-assertion',
        description:
          'Gateway ES256 assertion (audience __PRODUCT_KEY__-api, ≤ 30 s, bound to method, path and body, single use) naming the member session and organization.',
      },
      umbrellaAssertion: {
        type: 'apiKey',
        in: 'header',
        name: 'x-service-assertion',
        description: 'Umbrella ES256 assertion for the /_umbrella/* plugin contract.',
      },
    },
  });
  captureRawBody(app);
  registerPipeline(app, deps);

  app.get(
    '/health',
    { config: { caller: 'none' }, schema: { hide: true, response: { 200: statusSchema } } },
    () => ({ status: 'ok' as const }),
  );
  app.get(
    '/health/ready',
    { config: { caller: 'none' }, schema: { hide: true, response: { 200: statusSchema } } },
    async () => {
      for (const p of deps.probes.filter((x) => x.required)) {
        const ok = await p.probe().catch(() => false);
        if (!ok) throw new AppError('DEPENDENCY_UNAVAILABLE', 'Dependency unavailable');
      }
      return { status: 'ok' as const };
    },
  );

  await app.register(
    umbrellaRoutes({
      productKey: deps.config.PRODUCT_KEY,
      version: API_VERSION,
      probes: deps.probes,
    }),
  );
  await app.register(meRoutes());
  await app.register(branchRoutes({ db: deps.db }));
  return app;
}
