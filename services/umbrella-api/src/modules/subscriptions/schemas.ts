import { z } from 'zod';
import { ACTOR_KINDS, REASON_CATEGORIES, SUBSCRIPTION_STATES } from '@suntek/contracts';

const KEY = /^[a-z][a-z0-9-]{1,47}$/;
export const REASON_CODE = /^[A-Z][A-Z0-9_]{2,63}$/;

export const subscriptionParams = z
  .object({ orgId: z.uuid(), productKey: z.string().regex(KEY) })
  .strict();

export const newSubscriptionSchema = z
  .object({
    productKey: z.string().regex(KEY),
    planKey: z.string().regex(KEY),
    startAs: z.enum(['trial', 'active']).default('trial'),
  })
  .strict();
export type NewSubscriptionInput = z.infer<typeof newSubscriptionSchema>;

export const changeStateBody = z
  .object({
    targetState: z.enum(SUBSCRIPTION_STATES),
    expectedVersion: z.number().int().positive(),
    reasonCode: z.string().regex(REASON_CODE),
    reasonCategory: z.enum(REASON_CATEGORIES),
    reasonText: z.string().trim().min(1).max(500).optional(),
  })
  .strict();
export type ChangeStateInput = z.infer<typeof changeStateBody>;

export const legalHoldBody = z
  .object({
    enabled: z.boolean(),
    reason: z.string().trim().min(3).max(500),
    expectedVersion: z.number().int().positive(),
  })
  .strict();
export type LegalHoldInput = z.infer<typeof legalHoldBody>;

/** Per-organization maintenance window (V4 §5): 503 MAINTENANCE_MODE without touching billing state. */
export const maintenanceBody = z
  .object({
    enabled: z.boolean(),
    expectedVersion: z.number().int().positive(),
    reasonCode: z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/),
  })
  .strict();
export type MaintenanceInput = z.infer<typeof maintenanceBody>;

const ts = z.string().nullable();
export const subscriptionSchema = z.object({
  subscriptionId: z.uuid(),
  organizationId: z.uuid(),
  productId: z.uuid(),
  productKey: z.string(),
  planId: z.uuid(),
  state: z.enum(SUBSCRIPTION_STATES),
  stateReasonCode: z.string(),
  stateReasonCategory: z.enum(REASON_CATEGORIES),
  version: z.number().int(),
  legalHold: z.boolean(),
  maintenanceMode: z.boolean(),
  trialEndsAt: ts,
  graceUntil: ts,
  readOnlyUntil: ts,
  deactivatedAt: ts,
  retentionUntil: ts,
  changedAt: z.string(),
});
export type SubscriptionDto = z.infer<typeof subscriptionSchema>;

export const stateChangeResultSchema = z.object({
  organizationId: z.uuid(),
  productKey: z.string(),
  subscriptionId: z.uuid(),
  previousState: z.enum(SUBSCRIPTION_STATES),
  state: z.enum(SUBSCRIPTION_STATES),
  version: z.number().int(),
  propagation: z.literal('pending'),
});
export type StateChangeResult = z.infer<typeof stateChangeResultSchema>;

export const historyItemSchema = z.object({
  historyId: z.uuid(),
  fromState: z.enum(SUBSCRIPTION_STATES).nullable(),
  toState: z.enum(SUBSCRIPTION_STATES),
  fromVersion: z.number().int().nullable(),
  toVersion: z.number().int(),
  actorKind: z.enum(ACTOR_KINDS),
  actorIdentityId: z.uuid().nullable(),
  reasonCode: z.string(),
  reasonCategory: z.enum(REASON_CATEGORIES),
  reasonText: z.string().nullable(),
  requestId: z.string().nullable(),
  createdAt: z.string(),
});
export const historyPageSchema = z.object({
  items: z.array(historyItemSchema),
  nextCursor: z.string().nullable(),
});
