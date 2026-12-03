import { z } from 'zod';
import { pageQuerySchema, WEBHOOK_EVENT_TYPES } from '@suntek/contracts';

/** https only, no credentials, no fragment, ≤ 2048 chars (mirrors the 0008 check constraint). */
export const webhookUrl = z
  .string()
  .max(2048)
  .regex(/^https:\/\/[^\s/?#@]+(\/[^\s#]*)?$/, 'https URL without credentials or fragment');

export const createWebhookBody = z
  .object({
    productKey: z.string().regex(/^[a-z][a-z0-9-]{1,47}$/),
    organizationId: z.uuid().nullable().default(null),
    url: webhookUrl,
    eventTypes: z.array(z.enum(WEBHOOK_EVENT_TYPES)).min(1).max(50),
  })
  .strict();
export type CreateWebhookInput = z.infer<typeof createWebhookBody>;

export const endpointParams = z.object({ endpointId: z.uuid() }).strict();
export const deliveryParams = z.object({ deliveryId: z.uuid() }).strict();
export const versionBody = z.object({ expectedVersion: z.number().int().positive() }).strict();
export const statusBody = z
  .object({ status: z.enum(['active', 'disabled']), expectedVersion: z.number().int().positive() })
  .strict();
export const listQuery = pageQuerySchema.extend({
  productKey: z.string().regex(/^[a-z][a-z0-9-]{1,47}$/),
});
export const deliveriesQuery = pageQuerySchema;

export const endpointSchema = z.object({
  endpointId: z.uuid(),
  productKey: z.string(),
  organizationId: z.uuid().nullable(),
  url: z.string(),
  eventTypes: z.array(z.string()),
  status: z.enum(['active', 'disabled']),
  version: z.number().int(),
  previousSecretExpiresAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type EndpointDto = z.infer<typeof endpointSchema>;

export const endpointWithSecretSchema = z.object({
  endpoint: endpointSchema,
  /** Shown once; `null` on an idempotent replay. */
  secret: z.string().nullable(),
});
export type EndpointWithSecret = z.infer<typeof endpointWithSecretSchema>;

export const deliverySchema = z.object({
  deliveryId: z.uuid(),
  endpointId: z.uuid(),
  eventId: z.uuid(),
  eventType: z.string(),
  status: z.enum(['pending', 'leased', 'delivered', 'dead']),
  attempts: z.number().int(),
  nextAttemptAt: z.string(),
  lastStatusCode: z.number().int().nullable(),
  lastErrorCode: z.string().nullable(),
  deliveredAt: z.string().nullable(),
  createdAt: z.string(),
});
export type DeliveryDto = z.infer<typeof deliverySchema>;

export const endpointPageSchema = z.object({
  items: z.array(endpointSchema),
  nextCursor: z.string().nullable(),
});
export const deliveryPageSchema = z.object({
  items: z.array(deliverySchema),
  nextCursor: z.string().nullable(),
});
