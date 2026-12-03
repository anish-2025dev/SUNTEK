import { hostname } from 'node:os';
import type { Server } from 'node:http';
import { sql } from 'kysely';
import { pino, type Logger } from 'pino';
import { REDACT_PATHS } from '@suntek/contracts';
import { connectRedis, StreamConsumer } from '@suntek/redis-kit';
import { createDb, createPool } from '@suntek/tenant-db';
import { PollingLoop, startHealthServer } from '@suntek/worker-kit';
import type { Database } from '@__PRODUCT_KEY__/__short__-db';
import { branchSyncHandler } from './branch-sync.js';
import type { Config } from './config.js';
import { pruneInbox } from './prune.js';

export interface WorkerRuntime {
  log: Logger;
  /** Resolves after the health server listens and the consumer group exists. */
  start: () => Promise<Server>;
  stop: () => Promise<void>;
}

/** Stale-loop threshold for liveness: the consumer blocks at most 2 s per poll. */
const LIVE_WINDOW_MS = 60_000;

export async function createWorker(config: Config): Promise<WorkerRuntime> {
  const log = pino({
    level: config.LOG_LEVEL,
    name: '__short__-worker',
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
  });
  const pool = createPool({
    connectionString: config.__SHORT___WORKER_DB_URL,
    max: config.DB_POOL_MAX,
    applicationName: '__short__-worker',
  });
  const db = createDb<Database>(pool);
  // Blocking XREADGROUP holds its connection for up to `blockMs`: it gets a dedicated client so
  // health probes (and anything else) never queue behind it.
  const stream = await connectRedis({
    url: config.__SHORT___REDIS_URL,
    name: '__short__-worker-stream',
    commandTimeoutMs: 5_000,
  });
  const redis = await connectRedis({ url: config.__SHORT___REDIS_URL, name: '__short__-worker' });
  const consumer = new StreamConsumer({
    redis: stream,
    stream: config.EVENTS_STREAM,
    group: config.CONSUMER_GROUP,
    consumer: config.CONSUMER_NAME ?? hostname().slice(0, 64),
    // A new group replays retained history; the inbox makes that safe.
    startId: '0',
    batchSize: config.BATCH_SIZE,
    blockMs: 2_000,
    claimIdleMs: 60_000,
    onPoison: (entry, error) => {
      // Entry id and code only: payloads are never logged.
      log.error(
        { entryId: entry.id, type: entry.fields.type, code: error.code },
        'poison event dropped',
      );
    },
  });
  const handle = branchSyncHandler(db);
  const consume = new PollingLoop({
    name: 'branch-sync',
    busyDelayMs: 0,
    idleDelayMs: 0,
    maxErrorDelayMs: 30_000,
    tick: () =>
      consumer.poll(async (entry) => {
        const result = await handle(entry);
        if (result !== 'ignored') log.debug({ entryId: entry.id, result }, 'branch event');
      }),
    onError: (err, consecutive) => {
      log.warn({ err, consecutive }, 'event consumer failed; backing off');
    },
  });
  const prune = new PollingLoop({
    name: 'inbox-prune',
    busyDelayMs: 1_000,
    idleDelayMs: 60 * 60 * 1000,
    maxErrorDelayMs: 10 * 60 * 1000,
    tick: () => pruneInbox(db, config.INBOX_RETENTION_DAYS),
    onError: (err, consecutive) => {
      log.warn({ err, consecutive }, 'inbox prune failed');
    },
  });

  let server: Server | null = null;
  const bounded = <T>(p: Promise<T>) =>
    Promise.race([
      p,
      new Promise<never>((_, r) =>
        setTimeout(() => {
          r(new Error('timeout'));
        }, 1_000).unref(),
      ),
    ]);
  return {
    log,
    start: async () => {
      await consumer.ensureGroup();
      consume.start();
      prune.start();
      server = await startHealthServer(config.HOST, config.PORT, {
        live: () =>
          consume.lastSuccessAt === 0 || Date.now() - consume.lastSuccessAt < LIVE_WINDOW_MS,
        ready: async () => ({
          database: await bounded(sql`select 1`.execute(db)).then(
            () => true,
            () => false,
          ),
          valkey: await bounded(redis.ping()).then(
            () => true,
            () => false,
          ),
        }),
      });
      return server;
    },
    stop: async () => {
      await consume.stop();
      await prune.stop();
      await new Promise<void>((resolve) => {
        if (!server) resolve();
        else
          server.close(() => {
            resolve();
          });
      });
      await db.destroy();
      stream.disconnect();
      redis.disconnect();
    },
  };
}
