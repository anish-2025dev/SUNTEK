import type { FastifyPluginAsync } from 'fastify';
import { sql, type Kysely } from 'kysely';
import type { Redis } from '@suntek/redis-kit';
import type { Database } from '@suntek/umbrella-db';

/** Liveness never touches dependencies; readiness reports each dependency (package §5.2). */
export function healthRoutes(db: Kysely<Database>, redis: Pick<Redis, 'ping'>): FastifyPluginAsync {
  return (app) => {
    app.get('/health', { schema: { hide: true } }, () => ({ status: 'ok' }));
    app.get('/health/ready', { schema: { hide: true } }, async (_req, reply) => {
      const [pg, rd] = await Promise.all([
        sql`select 1`.execute(db).then(
          () => 'ok' as const,
          () => 'down' as const,
        ),
        redis.ping().then(
          () => 'ok' as const,
          () => 'down' as const,
        ),
      ]);
      const ready = pg === 'ok' && rd === 'ok';
      return reply
        .code(ready ? 200 : 503)
        .send({ status: ready ? 'ready' : 'degraded', checks: { postgres: pg, redis: rd } });
    });
    return Promise.resolve();
  };
}
