import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { AccessResolver, HttpAccessSource } from '@suntek/access-context';
import { productApiAudience, productPeerIssuer } from '@suntek/contracts';
import { EntitlementGuard, HttpLeaseSource } from '@suntek/entitlement-guard';
import { JwtVerifier, LocalEs256Signer } from '@suntek/key-signer';
import { connectRedis, ReplayCache, StreamTail, TtlCache, type Redis } from '@suntek/redis-kit';
import { AssertionVerifier } from '@suntek/service-assertion';
import { createDb, createPool } from '@suntek/tenant-db';
import { PollingLoop } from '@suntek/worker-kit';
import type { Database } from '@__PRODUCT_KEY__/__short__-db';
import { buildApp } from './app.js';
import type { Config } from './config.js';

export interface Runtime {
  app: FastifyInstance;
  close: () => Promise<void>;
}

/**
 * Wires __short__-api from configuration: bounded pool (`__short___app`), fail-fast Valkey (`__short__` ACL user),
 * gateway/Umbrella assertion verification, entitlement guard and access resolver (both calling
 * Umbrella with this workload's peer key, L2 in Valkey), and a broadcast stream reader that
 * invalidates both caches on Umbrella events.
 */
export async function createRuntime(config: Config): Promise<Runtime> {
  const key = config.PRODUCT_KEY;
  const pool = createPool({
    connectionString: config.__SHORT___API_DB_URL,
    max: config.DB_POOL_MAX,
    applicationName: '__short__-api',
    statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
  });
  const db = createDb<Database>(pool);
  const redis = await connectRedis({ url: config.__SHORT___REDIS_URL, name: '__short__-api' });
  // Blocking XREAD needs its own connection with a command timeout above the block time.
  const events: Redis = await connectRedis({
    url: config.__SHORT___REDIS_URL,
    name: '__short__-api-events',
    commandTimeoutMs: 5_000,
  });

  const signer = await LocalEs256Signer.fromPkcs8Pem(config.__SHORT___PEER_KID, config.__SHORT___PEER_KEY_PEM);
  const peer = {
    baseUrl: config.UMBRELLA_INTERNAL_URL,
    issuer: productPeerIssuer(key),
    signer,
    subject: `workload:${key}-api`,
  };
  const guard = new EntitlementGuard({
    productKey: key,
    source: new HttpLeaseSource({ ...peer, productKey: key }),
    verifier: new JwtVerifier(config.UMBRELLA_LEASE_JWKS_JSON),
    leaseIssuer: config.UMBRELLA_LEASE_ISSUER,
    l2: new TtlCache(redis, `ent:${key}:`),
  });
  const access = new AccessResolver({
    productKey: key,
    source: new HttpAccessSource(peer),
    l2: new TtlCache(redis, `access:${key}:`),
  });

  const trusted = [
    { issuer: config.GATEWAY_ISSUER, verifier: new JwtVerifier(config.GATEWAY_JWKS_JSON) },
  ];
  if (config.UMBRELLA_CALLER_ISSUER && config.UMBRELLA_CALLER_JWKS_JSON) {
    trusted.push({
      issuer: config.UMBRELLA_CALLER_ISSUER,
      verifier: new JwtVerifier(config.UMBRELLA_CALLER_JWKS_JSON),
    });
  }
  const verifier = new AssertionVerifier({
    trusted,
    audience: productApiAudience(key),
    replay: new ReplayCache(redis, key),
  });

  const timeout = <T>(p: Promise<T>, ms: number) =>
    Promise.race([
      p,
      new Promise<never>((_, reject) =>
        setTimeout(() => {
          reject(new Error('timeout'));
        }, ms).unref(),
      ),
    ]);
  const app = await buildApp({
    config,
    db,
    verifier,
    gatewayIssuer: config.GATEWAY_ISSUER,
    umbrellaIssuer: config.UMBRELLA_CALLER_ISSUER ?? null,
    guard,
    access,
    probes: [
      {
        name: 'database',
        required: true,
        probe: () => timeout(sql`select 1`.execute(db), 1_000).then(() => true),
      },
      {
        name: 'valkey',
        required: true,
        probe: () => timeout(redis.ping(), 1_000).then(() => true),
      },
    ],
  });

  const tail = new StreamTail(events, config.EVENTS_STREAM, { batchSize: 100, blockMs: 2_000 });
  const loop = new PollingLoop({
    name: '__short__-api-invalidation',
    busyDelayMs: 0,
    idleDelayMs: 0,
    maxErrorDelayMs: 10_000,
    tick: () =>
      tail.poll((entry) => {
        void guard.handleEvent(entry.fields).catch(() => undefined);
        access.handleEvent(entry.fields);
      }),
    onError: (err, n) => {
      app.log.warn({ err, consecutive: n }, 'event stream read failed');
    },
  });
  loop.start();

  return {
    app,
    close: async () => {
      await loop.stop();
      await app.close();
      await db.destroy();
      redis.disconnect();
      events.disconnect();
    },
  };
}
