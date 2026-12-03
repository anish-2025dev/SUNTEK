import type { Redis } from 'ioredis';

/**
 * Small string cache with per-entry TTL under one key prefix (e.g. `ent:suntek-hrs:`), used as the
 * shared L2 of entitlement snapshots. Callers treat every error as a miss (fail to the source).
 */
export class TtlCache {
  constructor(
    private readonly redis: Redis,
    private readonly prefix: string,
  ) {
    if (!/^[a-z][a-z0-9:_-]{1,63}:$/.test(prefix)) throw new Error('invalid cache prefix');
  }

  async get(key: string): Promise<string | null> {
    return this.redis.get(this.prefix + key);
  }

  async set(key: string, value: string, ttlMs: number): Promise<void> {
    await this.redis.set(this.prefix + key, value, 'PX', Math.max(1, Math.floor(ttlMs)));
  }

  async del(key: string): Promise<void> {
    await this.redis.del(this.prefix + key);
  }
}
