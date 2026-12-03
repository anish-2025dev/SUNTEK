import type { Kysely } from 'kysely';
import {
  accessForState,
  LEASE_TYPE,
  type EntitlementLeaseClaims,
  type SubscriptionState,
} from '@suntek/contracts';
import type { ISigner } from '@suntek/key-signer';
import type { Database } from '@suntek/umbrella-db';

export interface LeaseIssuer {
  signer: ISigner;
  issuer: string;
  ttlSeconds: number;
}

/**
 * Authoritative entitlement snapshot for one (organization, product): one indexed lookup on
 * `subscriptions (organization_id, product_id)` (unique) joined to its product and plan. A missing
 * product is `null` (404); a missing subscription is state `none` (no access).
 */
export async function resolveSnapshot(
  db: Kysely<Database>,
  organizationId: string,
  productKey: string,
): Promise<EntitlementLeaseClaims | null> {
  const product = await db
    .selectFrom('umbrella.products')
    .select(['product_id', 'status'])
    .where('product_key', '=', productKey)
    .executeTakeFirst();
  if (!product) return null;
  const sub = await db
    .selectFrom('umbrella.subscriptions as s')
    .innerJoin('umbrella.product_plans as p', (j) =>
      j.onRef('p.product_id', '=', 's.product_id').onRef('p.plan_id', '=', 's.plan_id'),
    )
    .select([
      's.state',
      's.version',
      's.legal_hold',
      's.maintenance_mode',
      'p.plan_key',
      'p.modules',
      'p.quotas_json',
    ])
    .where('s.organization_id', '=', organizationId)
    .where('s.product_id', '=', product.product_id)
    .executeTakeFirst();
  const productLive = product.status === 'active' || product.status === 'maintenance';
  const maintenance = product.status === 'maintenance' || (sub?.maintenance_mode ?? false);
  const state: SubscriptionState | 'none' = sub ? sub.state : 'none';
  const quotas: Record<string, number> = {};
  for (const [k, v] of Object.entries(sub?.quotas_json ?? {})) {
    if (Number.isSafeInteger(v) && v >= 0) quotas[k] = v;
  }
  return {
    org_id: organizationId,
    product_key: productKey,
    state,
    access: productLive ? accessForState(state, { maintenance }) : 'none',
    plan_key: sub?.plan_key ?? null,
    modules: sub?.modules ?? [],
    quotas,
    sub_version: sub ? sub.version : '0',
    // Unknown is never "no hold": without a subscription there is nothing to purge.
    legal_hold: sub?.legal_hold ?? false,
    maintenance,
  };
}

export async function signLease(
  lease: LeaseIssuer,
  claims: EntitlementLeaseClaims,
): Promise<string> {
  return lease.signer.sign(claims, {
    issuer: lease.issuer,
    audience: claims.product_key,
    subject: claims.org_id,
    ttlSeconds: lease.ttlSeconds,
    jwtId: crypto.randomUUID(),
    type: LEASE_TYPE,
  });
}
