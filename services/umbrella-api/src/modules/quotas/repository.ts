import { sql, type Kysely } from 'kysely';
import type { SubscriptionState } from '@suntek/contracts';
import type { Database } from '@suntek/umbrella-db';

export async function findQuotaContext(
  db: Kysely<Database>,
  organizationId: string,
  productKey: string,
  quotaKey: string,
): Promise<
  { product_id: string; state: SubscriptionState; quota_limit: string | null } | undefined
> {
  return db
    .selectFrom('umbrella.subscriptions as s')
    .innerJoin('umbrella.products as p', 'p.product_id', 's.product_id')
    .innerJoin('umbrella.product_plans as pl', (j) =>
      j.onRef('pl.plan_id', '=', 's.plan_id').onRef('pl.product_id', '=', 's.product_id'),
    )
    .select([
      's.product_id',
      's.state',
      sql<string | null>`(pl.quotas_json ->> ${quotaKey})`.as('quota_limit'),
    ])
    .where('s.organization_id', '=', organizationId)
    .where('p.product_key', '=', productKey)
    .executeTakeFirst();
}

/**
 * Single conditional upsert: concurrent callers serialise on the counter row and the update only
 * applies while `used + amount <= limit`. Returns null when the quota would be exceeded.
 */
export async function incrementWithinLimit(
  db: Kysely<Database>,
  v: { organizationId: string; productId: string; quotaKey: string; amount: string; limit: string },
): Promise<string | null> {
  const result = await sql<{ used: string }>`
    insert into umbrella.organization_quota_counters as c (organization_id, product_id, quota_key, used)
    select ${v.organizationId}::uuid, ${v.productId}::uuid, ${v.quotaKey}, ${v.amount}::bigint
    where ${v.amount}::bigint <= ${v.limit}::bigint
    on conflict (organization_id, product_id, quota_key) do update
      set used = c.used + excluded.used, updated_at = now()
      where c.used + excluded.used <= ${v.limit}::bigint
    returning c.used`.execute(db);
  return result.rows[0]?.used ?? null;
}
