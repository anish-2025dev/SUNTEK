import { randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';

const SID = /^[0-9a-f-]{36}$/i;
const SEGMENT = /^[a-z][a-z0-9_.-]{0,62}$/;

/**
 * `revoked:sid:{sid}` (V4 §10). PostgreSQL stays the source of truth; this cache lets every plane
 * reject a revoked session on its next request. TTL must outlive the longest access token plus skew.
 */
export class RevocationStore {
  constructor(
    private readonly redis: Redis,
    private readonly ttlSeconds: number,
  ) {
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 60)
      throw new Error('revocation TTL too short');
  }

  static ttlFor(
    maxAccessTtlSeconds: number,
    clockSkewSeconds: number,
    safetyMarginSeconds = 120,
  ): number {
    return maxAccessTtlSeconds + clockSkewSeconds + safetyMarginSeconds;
  }

  async revoke(sids: readonly string[]): Promise<void> {
    if (sids.length === 0) return;
    const pipeline = this.redis.multi();
    for (const sid of sids) {
      if (!SID.test(sid)) throw new Error('invalid sid');
      pipeline.set(`revoked:sid:${sid}`, '1', 'EX', this.ttlSeconds);
    }
    const results = await pipeline.exec();
    if (!results || results.some(([err]) => err !== null))
      throw new Error('revocation write failed');
  }

  /** Throws when Redis is unavailable: callers must fail closed. */
  async isRevoked(sid: string): Promise<boolean> {
    if (!SID.test(sid)) return true;
    return (await this.redis.exists(`revoked:sid:${sid}`)) === 1;
  }
}

/** One-time `jti` acceptance (`SET NX PX`). Returns false for a replay. */
export class ReplayCache {
  constructor(
    private readonly redis: Redis,
    private readonly namespace: string,
  ) {
    if (!SEGMENT.test(namespace)) throw new Error('invalid replay namespace');
  }

  async firstUse(jti: string, ttlMs: number): Promise<boolean> {
    if (jti.length < 8 || jti.length > 128) return false;
    const ok = await this.redis.set(
      `jti:${this.namespace}:${jti}`,
      '1',
      'PX',
      Math.max(1, Math.ceil(ttlMs)),
      'NX',
    );
    return ok === 'OK';
  }
}

const SLIDING_WINDOW = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
local count = redis.call('ZCARD', key)
if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local retry = window
  if oldest[2] then retry = tonumber(oldest[2]) + window - now end
  return {0, count, retry}
end
redis.call('ZADD', key, now, ARGV[4])
redis.call('PEXPIRE', key, window)
return {1, count + 1, 0}
`;

export interface RateLimitResult {
  allowed: boolean;
  count: number;
  retryAfterMs: number;
}

/**
 * Atomic sliding-window limiter (`rl:{namespace}:{scope}:{key}`, V4 §10) in one Lua call. Keys must
 * be opaque (hashes), never raw emails or phone numbers. Errors propagate: auth/OTP/admin callers fail
 * closed.
 */
export class SlidingWindowLimiter {
  constructor(
    private readonly redis: Redis,
    private readonly namespace: string,
  ) {
    if (!SEGMENT.test(namespace)) throw new Error('invalid limiter namespace');
  }

  async hit(scope: string, key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    if (!SEGMENT.test(scope)) throw new Error('invalid limiter scope');
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(key)) throw new Error('limiter key must be an opaque hash');
    const raw = (await this.redis.eval(
      SLIDING_WINDOW,
      1,
      `rl:${this.namespace}:${scope}:${key}`,
      Date.now(),
      windowMs,
      limit,
      `${Date.now()}-${randomBytes(6).toString('hex')}`,
    )) as [number, number, number];
    return { allowed: raw[0] === 1, count: raw[1], retryAfterMs: raw[2] };
  }
}
