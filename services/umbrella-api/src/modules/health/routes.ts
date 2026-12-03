import { sql } from 'kysely';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError } from '@suntek/contracts';
import type { Databases } from '../../db/database.js';

const healthSchema = z.object({ status: z.literal('ok') });

export function healthRoutes(dbs: Pick<Databases, 'control'>): FastifyPluginAsyncZod {
  return (app) => {
    app.get(
      '/health',
      {
        config: { serviceAssertion: false },
        schema: { hide: true, response: { 200: healthSchema } },
      },
      () => ({
        status: 'ok' as const,
      }),
    );

    app.get(
      '/ready',
      {
        config: { serviceAssertion: false },
        schema: { hide: true, response: { 200: healthSchema } },
      },
      async (req) => {
        try {
          await sql`select 1`.execute(dbs.control);
        } catch (err) {
          req.log.warn({ err }, 'readiness check failed');
          throw new AppError('DEPENDENCY_UNAVAILABLE', 'Database unavailable');
        }
        return { status: 'ok' as const };
      },
    );
    return Promise.resolve();
  };
}
