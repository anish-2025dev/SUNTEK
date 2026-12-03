import { z } from 'zod';
import { SUBSCRIPTION_STATES } from './subscription.js';

/** Event contracts published through the outbox to `stream:umbrella-events` (V4 §10). */
export const subscriptionStateChangedV1 = z
  .object({
    organizationId: z.uuid(),
    productId: z.uuid(),
    productKey: z.string().regex(/^[a-z][a-z0-9-]{1,47}$/),
    subscriptionId: z.uuid(),
    fromState: z.enum(SUBSCRIPTION_STATES).nullable(),
    toState: z.enum(SUBSCRIPTION_STATES),
    version: z.number().int().positive(),
    changedAt: z.iso.datetime({ offset: true }),
  })
  .strict();
export type SubscriptionStateChangedV1 = z.infer<typeof subscriptionStateChangedV1>;

export const EVENT_TYPES = {
  subscriptionStateChanged: 'subscription.state_changed.v1',
  organizationOnboarded: 'organization.onboarded.v1',
  productRegistered: 'product.registered.v1',
} as const;
