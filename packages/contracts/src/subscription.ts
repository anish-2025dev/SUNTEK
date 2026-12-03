/** Subscription lifecycle vocabulary shared by Umbrella, gateway and product guards (V4 §5). */
export const SUBSCRIPTION_STATES = [
  'trial',
  'active',
  'grace_period',
  'read_only',
  'suspended',
  'deactivated',
  'archived_deleted',
] as const;
export type SubscriptionState = (typeof SUBSCRIPTION_STATES)[number];

/**
 * Allowed single-toggle transitions (V4 §5). Shared so the console offers exactly what Umbrella
 * accepts; the server still decides (roles, legal hold, reason categories). `archived_deleted` is
 * terminal and reachable only through the purge workflow.
 */
export const SUBSCRIPTION_TRANSITIONS: Readonly<
  Record<SubscriptionState, readonly SubscriptionState[]>
> = {
  trial: ['active', 'grace_period', 'read_only', 'suspended', 'deactivated'],
  active: ['grace_period', 'read_only', 'suspended', 'deactivated'],
  grace_period: ['active', 'read_only', 'suspended', 'deactivated'],
  read_only: ['active', 'suspended', 'deactivated'],
  suspended: ['active', 'read_only', 'deactivated'],
  deactivated: ['active', 'archived_deleted'],
  archived_deleted: [],
};

/** ADR 0007. */
export const REASON_CATEGORIES = [
  'commercial',
  'security',
  'compliance',
  'operator',
  'system',
] as const;
export type ReasonCategory = (typeof REASON_CATEGORIES)[number];

export const ACTOR_KINDS = [
  'platform_admin',
  'billing_webhook',
  'scheduler',
  'member',
  'system',
  'support',
] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

export function isSubscriptionState(value: string): value is SubscriptionState {
  return (SUBSCRIPTION_STATES as readonly string[]).includes(value);
}
