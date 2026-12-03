import { z } from 'zod';
import { subscriptionSchema, newSubscriptionSchema } from '../subscriptions/schemas.js';

const KEY = /^[a-z][a-z0-9-]{1,47}$/;
const name200 = z.string().trim().min(2).max(200);
const country = z.string().regex(/^[A-Z]{2}$/);

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** 1-form fast path (V4 §4): customer → legal entity → organization → main branch → owner invite → subscriptions. */
export const onboardBody = z
  .object({
    customer: z
      .object({
        customerKey: z.string().regex(KEY),
        displayName: name200,
        billingEmail: z.email().max(254),
        billingPhone: z
          .string()
          .regex(/^\+[1-9]\d{7,14}$/)
          .optional(),
        billingCountry: country.default('IN'),
      })
      .strict(),
    legalEntity: z.object({ legalName: name200, jurisdiction: country.default('IN') }).strict(),
    organization: z
      .object({
        orgKey: z.string().regex(KEY),
        displayName: name200,
        timezone: z
          .string()
          .min(3)
          .max(64)
          .refine(isTimeZone, 'unknown IANA time zone')
          .default('Asia/Kolkata'),
      })
      .strict(),
    branch: z
      .object({
        branchKey: z.string().regex(KEY).default('main'),
        displayName: name200.default('Main'),
      })
      .strict()
      .default({ branchKey: 'main', displayName: 'Main' }),
    owner: z.object({ email: z.email().max(254) }).strict(),
    subscriptions: z.array(newSubscriptionSchema).max(20).default([]),
  })
  .strict()
  .refine(
    (b) => new Set(b.subscriptions.map((s) => s.productKey)).size === b.subscriptions.length,
    {
      error: 'each product may appear once',
      path: ['subscriptions'],
    },
  );
export type OnboardInput = z.infer<typeof onboardBody>;

export const onboardResultSchema = z.object({
  organizationId: z.uuid(),
  customerId: z.uuid(),
  legalEntityId: z.uuid(),
  branchId: z.uuid(),
  ownerInvite: z.object({
    inviteId: z.uuid(),
    expiresAt: z.string(),
    token: z
      .string()
      .nullable()
      .describe(
        'One-time invite secret. Returned only on the first response; null on idempotent replay.',
      ),
  }),
  subscriptions: z.array(subscriptionSchema),
});
export type OnboardResult = z.infer<typeof onboardResultSchema>;

export const organizationSchema = z.object({
  organizationId: z.uuid(),
  customerId: z.uuid(),
  legalEntityId: z.uuid(),
  parentOrganizationId: z.uuid().nullable(),
  orgKey: z.string(),
  displayName: z.string(),
  timezone: z.string(),
  status: z.enum(['pending', 'active', 'suspended', 'closed']),
  version: z.number().int(),
  statusReasonCode: z.string().nullable(),
  statusChangedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type OrganizationDto = z.infer<typeof organizationSchema>;

export const organizationPageSchema = z.object({
  items: z.array(organizationSchema),
  nextCursor: z.string().nullable(),
});

export const organizationDetailSchema = organizationSchema.extend({
  customerDisplayName: z.string(),
  subscriptions: z.array(subscriptionSchema),
});

/** Suspend or reactivate an organization (feature floor; plan C5/B6). */
export const changeOrganizationStatusBody = z
  .object({
    status: z.enum(['active', 'suspended']),
    expectedVersion: z.number().int().positive(),
    reasonCode: z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/),
  })
  .strict();
export type ChangeOrganizationStatusInput = z.infer<typeof changeOrganizationStatusBody>;

export const orgIdParams = z.object({ orgId: z.uuid() }).strict();
