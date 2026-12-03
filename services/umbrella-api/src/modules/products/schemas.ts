import { z } from 'zod';
import { PRODUCT_STATUSES } from '@suntek/contracts';

export const KEY = /^[a-z][a-z0-9-]{1,47}$/;
const httpsUrl = z.url({ protocol: /^https$/ }).max(2048);
const displayName = z.string().trim().min(2).max(120);
/** Money and large counters travel as decimal strings: never JS floats (CLAUDE.md §4). */
const nonNegativeIntString = z.string().regex(/^(0|[1-9]\d{0,17})$/);

export const productKeyParams = z.object({ productKey: z.string().regex(KEY) }).strict();

export const createProductBody = z
  .object({
    productKey: z.string().regex(KEY),
    displayName,
    integrationMode: z.enum(['first_party', 'standalone']),
    manifestUrl: httpsUrl.optional(),
    healthUrl: httpsUrl.optional(),
    provisionUrl: httpsUrl.optional(),
    exportUrl: httpsUrl.optional(),
    lifecycleUrl: httpsUrl.optional(),
    defaultRetentionDays: z.number().int().min(30).max(3650).default(365),
    offlineLeaseMaxSeconds: z.number().int().min(0).max(604_800).default(14_400),
  })
  .strict()
  .refine((b) => b.integrationMode !== 'first_party' || b.manifestUrl !== undefined, {
    error: 'first_party products require manifestUrl',
    path: ['manifestUrl'],
  });
export type CreateProductInput = z.infer<typeof createProductBody>;

export const productSchema = z.object({
  productId: z.uuid(),
  productKey: z.string(),
  displayName: z.string(),
  integrationMode: z.enum(['first_party', 'standalone']),
  status: z.enum(PRODUCT_STATUSES),
  version: z.number().int(),
  protocolVersion: z.string(),
  manifestUrl: z.string().nullable(),
  healthUrl: z.string().nullable(),
  provisionUrl: z.string().nullable(),
  exportUrl: z.string().nullable(),
  lifecycleUrl: z.string().nullable(),
  defaultRetentionDays: z.number().int(),
  offlineLeaseMaxSeconds: z.number().int(),
  /** Pinned UI manifest (first-party products), or `null` when none is active. */
  activeManifestId: z.uuid().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProductDto = z.infer<typeof productSchema>;

export const productPageSchema = z.object({
  items: z.array(productSchema),
  nextCursor: z.string().nullable(),
});

export const changeProductStatusBody = z
  .object({
    status: z.enum(PRODUCT_STATUSES),
    expectedVersion: z.number().int().positive(),
    reasonCode: z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/),
  })
  .strict();
export type ChangeProductStatusInput = z.infer<typeof changeProductStatusBody>;

export const createPlanBody = z
  .object({
    planKey: z.string().regex(KEY),
    displayName,
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .default('INR'),
    priceMinor: nonNegativeIntString.describe('Price in minor units (paise) as a decimal string'),
    billingInterval: z.enum(['month', 'year', 'one_time', 'free']),
    trialDays: z.number().int().min(0).max(365).default(14),
    graceDays: z.number().int().min(0).max(90).default(7),
    readOnlyDays: z.number().int().min(0).max(365).default(30),
    modules: z
      .array(z.string().regex(/^[a-z][a-z0-9_.-]{1,63}$/))
      .max(100)
      .default([]),
    quotas: z
      .record(
        z.string().regex(/^[a-z][a-z0-9_]{1,63}$/),
        z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      )
      .default({}),
  })
  .strict()
  .refine((b) => b.billingInterval !== 'free' || b.priceMinor === '0', {
    error: 'free plans must have priceMinor 0',
    path: ['priceMinor'],
  })
  .refine((b) => Object.keys(b.quotas).length <= 50, {
    error: 'at most 50 quotas',
    path: ['quotas'],
  });
export type CreatePlanInput = z.infer<typeof createPlanBody>;

export const planSchema = z.object({
  planId: z.uuid(),
  productId: z.uuid(),
  planKey: z.string(),
  displayName: z.string(),
  currency: z.string(),
  priceMinor: z.string(),
  billingInterval: z.enum(['month', 'year', 'one_time', 'free']),
  trialDays: z.number().int(),
  graceDays: z.number().int(),
  readOnlyDays: z.number().int(),
  modules: z.array(z.string()),
  quotas: z.record(z.string(), z.number()),
  isActive: z.boolean(),
  createdAt: z.string(),
});
export type PlanDto = z.infer<typeof planSchema>;

export const createMetricBody = z
  .object({
    metricKey: z.string().regex(/^[a-z][a-z0-9_]{1,60}$/),
    description: z.string().trim().min(2).max(300),
    unit: z.enum(['count', 'bytes', 'milliseconds', 'basis_points']),
    maxDaily: z
      .string()
      .regex(/^[1-9]\d{0,17}$/)
      .default('1000000000'),
  })
  .strict();
export type CreateMetricInput = z.infer<typeof createMetricBody>;

export const metricSchema = z.object({
  productId: z.uuid(),
  metricKey: z.string(),
  description: z.string(),
  unit: z.enum(['count', 'bytes', 'milliseconds', 'basis_points']),
  maxDaily: z.string(),
  enabled: z.boolean(),
});
export type MetricDto = z.infer<typeof metricSchema>;
