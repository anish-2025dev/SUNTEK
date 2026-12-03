import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { pino } from 'pino';
import { REDACT_PATHS } from '@suntek/contracts';
import { LocalSecretProvider } from '@suntek/crypto-kit';
import { connectRedis, StreamConsumer, UMBRELLA_EVENTS_STREAM } from '@suntek/redis-kit';
import { createDb, createPool } from '@suntek/tenant-db';
import type { Database } from '@suntek/umbrella-db';
import { PollingLoop, startHealthServer } from '@suntek/worker-kit';
import { loadConfig } from './config.js';
import { FANOUT_CONSUMER, fanOut } from './fanout.js';
import { WebhookSender } from './sender.js';
import { HttpsTransport } from './transport.js';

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
    applicationName: 'webhook-dispatcher',
  }),
);
// Blocking XREADGROUP needs its own connection with a command timeout above the block time.
const streamRedis = await connectRedis({
  url: config.UMBRELLA_REDIS_URL,
  name: 'webhook-dispatcher',
  commandTimeoutMs: 5_000,
});
streamRedis.on('error', (err: Error) => {
  log.warn({ code: (err as { code?: string }).code }, 'valkey error');
});
// Readiness gets its own connection: a command on `streamRedis` queues behind the blocking read and
// would wait up to the block time while the stream is idle.
const healthRedis = await connectRedis({
  url: config.UMBRELLA_REDIS_URL,
  name: 'webhook-dispatcher-health',
  commandTimeoutMs: 1_000,
});
healthRedis.on('error', (err: Error) => {
  log.warn({ code: (err as { code?: string }).code }, 'valkey health connection error');
});
const instance = `dispatcher-${randomUUID()}`;
const consumer = new StreamConsumer({
  redis: streamRedis,
  stream: UMBRELLA_EVENTS_STREAM,
  group: FANOUT_CONSUMER,
  consumer: instance,
  startId: '0',
  batchSize: config.FANOUT_BATCH_SIZE,
  blockMs: 2_000,
  onPoison: (entry, error) => {
    log.error(
      { streamId: entry.id, code: error.code, alert: 'webhook_poison' },
      'poison stream entry',
    );
  },
});
await consumer.ensureGroup();
const sender = new WebhookSender({
  db,
  secrets: LocalSecretProvider.fromEnv(process.env),
  transport: new HttpsTransport({
    timeoutMs: config.WEBHOOK_TIMEOUT_MS,
    allowPrivateTargets: config.WEBHOOK_ALLOW_PRIVATE_TARGETS,
    ...(config.WEBHOOK_EXTRA_CA_PEM === undefined
      ? {}
      : { ca: config.WEBHOOK_EXTRA_CA_PEM.replace(/\\n/g, '\n') }),
  }),
  owner: instance,
  batchSize: config.SENDER_BATCH_SIZE,
  perEndpoint: config.SENDER_PER_ENDPOINT,
  leaseSeconds: Math.ceil(config.WEBHOOK_TIMEOUT_MS / 1000) * 3,
  onDead: (d) => {
    log.error({ ...d, alert: 'webhook_dead' }, 'webhook delivery moved to dead');
  },
});

const fanoutLoop = new PollingLoop({
  name: 'fanout',
  busyDelayMs: 0,
  idleDelayMs: 0, // XREADGROUP blocks for up to 2 s when idle
  tick: () =>
    consumer.poll(async (entry) => {
      const n = await fanOut(db, entry);
      if (n > 0) log.info({ eventType: entry.fields.type, deliveries: n }, 'fan-out');
    }),
  onError: (error, n) => {
    log.warn({ err: error, consecutive: n }, 'fan-out failed');
  },
});
const senderLoop = new PollingLoop({
  name: 'sender',
  busyDelayMs: config.SENDER_BUSY_POLL_MS,
  idleDelayMs: config.SENDER_IDLE_POLL_MS,
  tick: async () => {
    const r = await sender.tick();
    if (r.leased > 0) log.info(r, 'sender tick');
    return r.leased;
  },
  onError: (error, n) => {
    log.warn({ err: error, consecutive: n }, 'sender tick failed');
  },
});

const health = await startHealthServer(config.HOST, config.PORT, {
  live: () => {
    const stale = Date.now() - 120_000;
    return [fanoutLoop, senderLoop].every((l) => l.lastSuccessAt === 0 || l.lastSuccessAt > stale);
  },
  ready: async () => {
    const [pg, valkey] = await Promise.all([
      sql`select 1`.execute(db).then(
        () => true,
        () => false,
      ),
      healthRedis.ping().then(
        () => true,
        () => false,
      ),
    ]);
    return { postgres: pg, valkey };
  },
});
fanoutLoop.start();
senderLoop.start();
log.info({ instance, port: config.PORT }, 'webhook dispatcher started');

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  log.info({ signal }, 'shutting down');
  const timer = setTimeout(() => process.exit(1), config.WEBHOOK_TIMEOUT_MS + 5_000);
  timer.unref();
  await Promise.all([fanoutLoop.stop(), senderLoop.stop()]);
  health.close();
  await db.destroy();
  streamRedis.disconnect();
  healthRedis.disconnect();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
