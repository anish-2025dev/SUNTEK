import { z } from 'zod';
import { roleKey } from '@suntek/contracts';

export const orgParams = z.object({ orgId: z.uuid() }).strict();

export const internalBranchSchema = z.object({
  branchId: z.uuid(),
  branchKey: z.string(),
  displayName: z.string(),
  status: z.enum(['active', 'inactive', 'closed']),
  version: z.number().int().positive(),
});
export const internalBranchPageSchema = z.object({
  items: z.array(internalBranchSchema),
  nextCursor: z.string().nullable(),
});

/**
 * Self-service provisioning by a product (e.g. HRS "enable self-service" for an employee). The
 * phone travels only in this body; `correlationId` is the product's own record id and doubles as
 * the idempotency key, so a retried outbox delivery provisions once.
 */
export const provisionMemberBody = z
  .object({
    organizationId: z.uuid(),
    correlationId: z.uuid(),
    phone: z.string().min(8).max(20),
    displayName: z.string().trim().min(2).max(120).optional(),
    roleKeys: z.array(roleKey).min(1).max(10),
    branchId: z.uuid().nullable(),
  })
  .strict();
export type ProvisionMemberInput = z.infer<typeof provisionMemberBody>;

export const provisionMemberResponse = z
  .object({
    membershipId: z.uuid(),
    status: z.enum(['invited', 'active']),
    created: z.boolean(),
  })
  .strict();
export type ProvisionMemberResponse = z.infer<typeof provisionMemberResponse>;
