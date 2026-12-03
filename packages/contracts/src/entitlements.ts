import { z } from 'zod';
import type { ErrorCode } from './errors.js';
import { SUBSCRIPTION_STATES, type SubscriptionState } from './subscription.js';

/** `typ` header of signed entitlement leases (V4 §10), distinct from access tokens and assertions. */
export const LEASE_TYPE = 'suntek-lease+jwt';

/** Request risk classes (owner answer R-5, plan E5). */
export const RISKS = ['read', 'low', 'high'] as const;
export type Risk = (typeof RISKS)[number];

/** What a subscription state permits: everything, reads only, or nothing. */
export type Access = 'full' | 'read' | 'none';

export interface AccessOptions {
  /** Product-wide or per-subscription maintenance: reads only. */
  maintenance?: boolean;
  /** A published agreement awaits the owner's sign-off: reads only (V4 §5 AGREEMENT_PENDING). */
  agreementPending?: boolean;
  /** Organization status; anything but active denies everything (plan B6). Defaults to active. */
  orgActive?: boolean;
}

/**
 * State → access (V4 §5). `grace_period` keeps full access (payment grace); `read_only`, maintenance and
 * a pending agreement allow reads only; terminal and suspended states, and suspended organizations,
 * allow nothing. Guards that only read `access` therefore stay safe when new restrictions appear.
 */
export function accessForState(
  state: SubscriptionState | 'none',
  options: AccessOptions = {},
): Access {
  if (options.orgActive === false) return 'none';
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
  if ((options.maintenance || options.agreementPending) && access === 'full') access = 'read';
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
  /** Sprint 4 (additive): defaults keep leases from earlier issuers valid. */
  org_active: z.boolean().default(true),
  agreement_pending: z.boolean().default(false),
});
export type EntitlementLeaseClaims = z.infer<typeof entitlementLeaseClaims>;

/** Error codes for a lease's restrictions: `all` denies every request, `write` only mutations. */
export interface DenialCodes {
  all: ErrorCode | null;
  write: ErrorCode | null;
}

/**
 * Most specific reason first (V4 §5, §9): a suspended organization, then a product without access,
 * then maintenance (503 + Retry-After), a pending agreement, and finally a read-only subscription.
 */
export function denialCodes(
  c: Pick<EntitlementLeaseClaims, 'access' | 'maintenance' | 'org_active' | 'agreement_pending'>,
): DenialCodes {
  if (!c.org_active) return { all: 'ORGANIZATION_SUSPENDED', write: 'ORGANIZATION_SUSPENDED' };
  if (c.access === 'none') return { all: 'PRODUCT_SUSPENDED', write: 'PRODUCT_SUSPENDED' };
  if (c.maintenance) return { all: null, write: 'MAINTENANCE_MODE' };
  if (c.agreement_pending) return { all: null, write: 'AGREEMENT_PENDING' };
  if (c.access === 'read') return { all: null, write: 'PRODUCT_READ_ONLY' };
  return { all: null, write: null };
}

export const entitlementResolveRequest = z
  .object({
    organizationId: z.uuid(),
    productKey: z.string().regex(/^[a-z][a-z0-9-]{1,47}$/),
  })
  .strict();
export type EntitlementResolveRequest = z.infer<typeof entitlementResolveRequest>;
