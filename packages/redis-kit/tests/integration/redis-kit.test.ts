import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ReplayCache,
  RevocationStore,
  SlidingWindowLimiter,
  StreamTail,
  TtlCache,
  connectRedis,
  createRedis,
  type Redis,
} from '../../src/index.js';

const URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379/0';
let redis: Redis;

beforeAll(async () => {
  redis = await connectRedis({ url: URL, name: 'redis-kit-test' });
});
afterAll(async () => {
  await redis.quit();
});

const opaque = () => randomBytes(12).toString('hex');

describe('RevocationStore', () => {
  it('revokes sids with a TTL that outlives access tokens', async () => {
    const store = new RevocationStore(redis, RevocationStore.ttlFor(900, 5));
    const sid = randomUUID();
    expect(await store.isRevoked(sid)).toBe(false);
    await store.revoke([sid]);
    expect(await store.isRevoked(sid)).toBe(true);
    const ttl = await redis.ttl(`revoked:sid:${sid}`);
    expect(ttl).toBeGreaterThan(900);
    expect(ttl).toBeLessThanOrEqual(1025);
    expect(await store.isRevoked('not-a-sid')).toBe(true);
  });
});

describe('SlidingWindowLimiter', () => {
  it('admits exactly `limit` hits under parallel contention', async () => {
    const limiter = new SlidingWindowLimiter(redis, 'umbrella');
    const key = opaque();
    const results = await Promise.all(
      Array.from({ length: 25 }, () => limiter.hit('test', key, 10, 60_000)),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(10);
    const denied = results.find((r) => !r.allowed);
    expect(denied?.retryAfterMs).toBeGreaterThan(0);
  });

  it('refuses raw identifiers as keys', async () => {
    const limiter = new SlidingWindowLimiter(redis, 'umbrella');
    await expect(limiter.hit('test', 'user@example.com', 1, 1000)).rejects.toThrow();
  });
});

describe('ReplayCache', () => {
  it('accepts a jti exactly once even under parallel delivery', async () => {
    const cache = new ReplayCache(redis, 'umbrella');
    const jti = randomUUID();
    const results = await Promise.all(
      Array.from({ length: 10 }, () => cache.firstUse(jti, 30_000)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});

describe('fail-fast behaviour', () => {
  it('rejects quickly when the server is unreachable (callers fail closed)', async () => {
    const down = createRedis({ url: 'redis://127.0.0.1:1', name: 'down', connectTimeoutMs: 200 });
    down.on('error', () => undefined);
    const store = new RevocationStore(down, 1000);
    const started = Date.now();
    await expect(store.isRevoked(randomUUID())).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(3_000);
    down.disconnect();
  });
});

describe('StreamTail', () => {
  it('does not skip entries added between polls (regression: "$" must be pinned once)', async () => {
    const stream = `stream:umbrella-tail-${opaque()}`;
    await redis.xadd(stream, '*', 'n', 'before-start');
    const tail = new StreamTail(redis, stream, { blockMs: 10 });
    const seen: string[] = [];
    expect(await tail.poll((e) => seen.push(e.fields.n ?? ''))).toBe(0);
    await redis.xadd(stream, '*', 'n', 'a');
    await redis.xadd(stream, '*', 'n', 'b');
    await tail.poll((e) => seen.push(e.fields.n ?? ''));
    await redis.xadd(stream, '*', 'n', 'c');
    await tail.poll((e) => seen.push(e.fields.n ?? ''));
    expect(seen).toEqual(['a', 'b', 'c']);
    await redis.del(stream);
  });
});

describe('TtlCache', () => {
  it('stores values under its prefix with a TTL and rejects unsafe prefixes', async () => {
    const cache = new TtlCache(redis, 'ent:test-product:');
    const key = opaque();
    await cache.set(key, 'v', 5_000);
    expect(await cache.get(key)).toBe('v');
    expect(await redis.pttl(`ent:test-product:${key}`)).toBeGreaterThan(4_000);
    await cache.del(key);
    expect(await cache.get(key)).toBeNull();
    expect(() => new TtlCache(redis, 'ent:*')).toThrow('invalid cache prefix');
  });
});
