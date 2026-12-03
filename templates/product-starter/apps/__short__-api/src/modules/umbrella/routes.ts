import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import {
  overallHealth,
  PRODUCT_HEALTH_PATH,
  productHealth,
  type ProductHealth,
  type ProductHealthStatus,
} from '@suntek/contracts';

export interface DependencyProbe {
  name: string;
  required: boolean;
  /** Must be bounded by its own timeout; a rejection counts as `down`. */
  probe: () => Promise<boolean>;
}

export async function checkHealth(
  productKey: string,
  version: string,
  probes: readonly DependencyProbe[],
  now: () => Date = () => new Date(),
): Promise<ProductHealth> {
  const checks = await Promise.all(
    probes.map(async (p) => {
      const ok = await p.probe().catch(() => false);
      return { name: p.name, status: (ok ? 'ok' : 'down') as ProductHealthStatus };
    }),
  );
  return {
    schemaVersion: 1,
    productKey,
    version,
    status: overallHealth(
      checks,
      probes.filter((p) => p.required).map((p) => p.name),
    ),
    checks,
    checkedAt: now().toISOString(),
  };
}

/** `/_umbrella/*` plugin contract (V4 §4): Umbrella-only, assertion-verified. */
export function umbrellaRoutes(deps: {
  productKey: string;
  version: string;
  probes: readonly DependencyProbe[];
}): FastifyPluginAsyncZod {
  return (app) => {
    app.get(
      PRODUCT_HEALTH_PATH,
      {
        config: { caller: 'umbrella' },
        schema: {
          operationId: 'umbrellaHealth',
          summary: 'Product health for Umbrella (no PII, no infrastructure details)',
          tags: ['umbrella'],
          security: [{ umbrellaAssertion: [] }],
          response: { 200: productHealth },
        },
      },
      () => checkHealth(deps.productKey, deps.version, deps.probes),
    );
    return Promise.resolve();
  };
}
