import { sql } from 'kysely';
import { pino } from 'pino';
import { REDACT_PATHS } from '@suntek/contracts';
import { connectRedis, RevocationStore } from '@suntek/redis-kit';
import { createDb, createPool } from '@suntek/tenant-db';
import type { Database } from '@suntek/umbrella-db';
import { loadConfig } from './config.js';
import { PollingLoop, startHealthServer } from '@suntek/worker-kit';
import { runJanitor } from './janitor.js';
import { OutboxRelay } from './relay.js';

const config = loadConfig(process.env);
const log = pino({
  level: config.LOG_LEVEL,
  redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
});
const db = createDb<Database>(
  createPool({
    connectionString: config.WORKER_DB_URL,
    max: config.DB_POOL_MAX,
    statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
    applicationName: 'outbox-relay',
  }),
);
const redis = await connectRedis({ url: config.UMBRELLA_REDIS_URL, name: 'outbox-relay' });
redis.on('error', (err: Error) => {
  log.warn({ code: (err as { code?: string }).code }, 'valkey error');
});

const relay = new OutboxRelay({
  db,
  redis,
  batchSize: config.RELAY_BATCH_SIZE,
  leaseSeconds: config.RELAY_LEASE_SECONDS,
  maxAttempts: config.RELAY_MAX_ATTEMPTS,
  streamMaxLen: config.STREAM_MAXLEN,
  revocations: new RevocationStore(redis, config.REVOCATION_TTL_SECONDS),
  onDead: (e) => {
    log.error({ ...e, alert: 'outbox_dead' }, 'outbox event moved to dead');
  },
});
const relayLoop = new PollingLoop({
  name: 'relay',
  busyDelayMs: config.RELAY_BUSY_POLL_MS,
  idleDelayMs: config.RELAY_IDLE_POLL_MS,
  tick: async () => {
    const r = await relay.tick();
    if (r.leased + r.dead > 0) log.info({ ...r, owner: relay.owner }, 'relay tick');
    return r.leased + r.dead;
  },
  onError: (error, n) => {
    log.warn({ err: error, consecutive: n }, 'relay tick failed');
  },
});
const janitorLoop = new PollingLoop({
  name: 'janitor',
  busyDelayMs: config.JANITOR_INTERVAL_MS,
  idleDelayMs: config.JANITOR_INTERVAL_MS,
  tick: async () => {
    const r = await runJanitor({
      db,
      outboxRetentionDays: config.OUTBOX_RETENTION_DAYS,
      processedRetentionDays: config.PROCESSED_RETENTION_DAYS,
    });
    if (r.outbox + r.processed > 0) log.info(r, 'janitor pruned');
    return 0;
  },
  onError: (error, n) => {
    log.warn({ err: error, consecutive: n }, 'janitor failed');
  },
});

const staleAfterMs = Math.max(60_000, config.RELAY_IDLE_POLL_MS * 10);
const health = await startHealthServer(config.HOST, config.PORT, {
  live: () => Date.now() - relayLoop.lastSuccessAt < staleAfterMs || relayLoop.lastSuccessAt === 0,
  ready: async () => {
    const [pg, valkey] = await Promise.all([
      sql`select 1`.execute(db).then(
        () => true,
        () => false,
      ),
      redis.ping().then(
        () => true,
        () => false,
      ),
    ]);
    return { postgres: pg, valkey };
  },
});
relayLoop.start();
janitorLoop.start();
log.info({ owner: relay.owner, port: config.PORT }, 'outbox relay started');

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  log.info({ signal }, 'shutting down');
  const timer = setTimeout(() => process.exit(1), 10_000);
  timer.unref();
  await Promise.all([relayLoop.stop(), janitorLoop.stop()]);
  health.close();
  await db.destroy();
  redis.disconnect();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
