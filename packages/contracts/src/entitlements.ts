import { z } from 'zod';
import { SUBSCRIPTION_STATES, type SubscriptionState } from './subscription.js';

/** `typ` header of signed entitlement leases (V4 §10), distinct from access tokens and assertions. */
export const LEASE_TYPE = 'suntek-lease+jwt';

/** Request risk classes (owner answer R-5, plan E5). */
export const RISKS = ['read', 'low', 'high'] as const;
export type Risk = (typeof RISKS)[number];

/** What a subscription state permits: everything, reads only, or nothing. */
export type Access = 'full' | 'read' | 'none';

/**
 * State → access (V4 §5). `grace_period` keeps full access (payment grace); `read_only` and product or
 * subscription maintenance allow reads only; terminal and suspended states allow nothing.
 */
export function accessForState(
  state: SubscriptionState | 'none',
  options: { maintenance?: boolean } = {},
): Access {
  let access: Access;
  switch (state) {
    case 'trial':
    case 'active':
    case 'grace_period':
      access = 'full';
      break;
    case 'read_only':
      access = 'read';
      break;
    default:
      access = 'none';
  }
  if (options.maintenance && access === 'full') access = 'read';
  return access;
}

/** Claims of an entitlement lease; `sub` is the organization id and `aud` the product key. */
export const entitlementLeaseClaims = z.object({
  org_id: z.uuid(),
  product_key: z.string().regex(/^[a-z][a-z0-9-]{1,47}$/),
  state: z.enum([...SUBSCRIPTION_STATES, 'none']),
  access: z.enum(['full', 'read', 'none']),
  plan_key: z.string().nullable(),
  modules: z.array(z.string()).max(200),
  quotas: z.record(z.string(), z.number().int().nonnegative()),
  /** Subscription version (decimal string, bigint-safe); `0` when no subscription exists. */
  sub_version: z.string().regex(/^\d{1,19}$/),
  legal_hold: z.boolean(),
  maintenance: z.boolean(),
});
export type EntitlementLeaseClaims = z.infer<typeof entitlementLeaseClaims>;

export const entitlementResolveRequest = z
  .object({
    organizationId: z.uuid(),
    productKey: z.string().regex(/^[a-z][a-z0-9-]{1,47}$/),
  })
  .strict();
export type EntitlementResolveRequest = z.infer<typeof entitlementResolveRequest>;
