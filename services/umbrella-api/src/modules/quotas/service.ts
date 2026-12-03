import type { Kysely } from 'kysely';
import { AppError } from '@suntek/contracts';
import type { Database } from '@suntek/umbrella-db';
import * as repo from './repository.js';

const QUOTA_KEY = /^[a-z][a-z0-9_]{1,63}$/;
const CONSUMING_STATES = new Set(['trial', 'active', 'grace_period']);

export interface QuotaConsumption {
  used: string;
  limit: string;
}

/**
 * Atomically consumes `amount` of a plan quota (`organization_quota_counters`, V4 §5). The single
 * conditional upsert `used + amount <= limit` is race-free: concurrent callers serialise on the
 * counter row, and the loser of the last unit gets QUOTA_EXCEEDED instead of overshooting.
 * Counts are bigint (decimal strings in JS), never floats.
 */
export async function consumeQuota(
  db: Kysely<Database>,
  input: { organizationId: string; productKey: string; quotaKey: string; amount: bigint },
): Promise<QuotaConsumption> {
  if (!QUOTA_KEY.test(input.quotaKey)) throw new AppError('VALIDATION_ERROR', 'Invalid quota key');
  if (input.amount <= 0n) throw new AppError('VALIDATION_ERROR', 'Amount must be positive');

  const sub = await repo.findQuotaContext(
    db,
    input.organizationId,
    input.productKey,
    input.quotaKey,
  );
  if (!sub)
    throw new AppError('NOT_FOUND', 'Subscription not found', { productKey: input.productKey });
  if (!CONSUMING_STATES.has(sub.state)) {
    const code = sub.state === 'read_only' ? 'PRODUCT_READ_ONLY' : 'PRODUCT_SUSPENDED';
    throw new AppError(code, 'Subscription does not allow usage', { productKey: input.productKey });
  }
  if (sub.quota_limit === null || !/^\d{1,18}$/.test(sub.quota_limit)) {
    throw new AppError('QUOTA_EXCEEDED', 'Quota is not included in the plan', {
      productKey: input.productKey,
      details: { quotaKey: input.quotaKey },
    });
  }
  const limit = sub.quota_limit;
  const amount = input.amount.toString();

  const used = await repo.incrementWithinLimit(db, {
    organizationId: input.organizationId,
    productId: sub.product_id,
    quotaKey: input.quotaKey,
    amount,
    limit,
  });
  if (used === null) {
    throw new AppError('QUOTA_EXCEEDED', 'Quota exhausted', {
      productKey: input.productKey,
      details: { quotaKey: input.quotaKey, limit },
    });
  }
  return { used, limit };
}
