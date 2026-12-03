import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { AppError } from '@suntek/contracts';
import type { SlidingWindowLimiter } from '@suntek/redis-kit';

/** Opaque limiter key: never a raw email/phone/IP in Redis. */
export function limiterKey(...parts: (string | Buffer)[]): string {
  const h = createHash('sha256');
  for (const p of parts) h.update(p).update('\u0000');
  return h.digest('base64url').slice(0, 43);
}

export interface Limit {
  scope: string;
  key: string;
  limit: number;
  windowMs: number;
}

/**
 * Authentication limits fail CLOSED (V4 §10): if Valkey is unreachable the request is refused with
 * 503 rather than allowing unthrottled password/OTP guessing.
 */
export async function enforceLimits(
  limiter: SlidingWindowLimiter,
  limits: readonly Limit[],
): Promise<void> {
  for (const l of limits) {
    let result;
    try {
      result = await limiter.hit(l.scope, l.key, l.limit, l.windowMs);
    } catch (cause) {
      throw new AppError('DEPENDENCY_UNAVAILABLE', 'Rate limiter unavailable', { cause });
    }
    if (!result.allowed) {
      throw new AppError('RATE_LIMITED', 'Too many attempts, try again later', {
        details: { retryAfterSeconds: Math.max(1, Math.ceil(result.retryAfterMs / 1000)) },
      });
    }
  }
}

export function clientIp(req: FastifyRequest): string {
  return req.ip;
}
