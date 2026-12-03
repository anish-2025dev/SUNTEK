import { z } from 'zod';
import { pageQuerySchema } from '@suntek/contracts';

const version = z.number().int().positive();
const branchKey = z.string().regex(/^[a-z][a-z0-9-]{1,47}$/);
const displayName = z.string().trim().min(2).max(200);
const phone = z.string().min(8).max(20);

export const branchParams = z.object({ branchId: z.uuid() }).strict();
export const memberParams = z.object({ membershipId: z.uuid() }).strict();
export const grantParams = memberParams.extend({ membershipRoleId: z.uuid() }).strict();

export const createBranchBody = z.object({ branchKey, displayName }).strict();
export type CreateBranchInput = z.infer<typeof createBranchBody>;

export const updateBranchBody = z
  .object({
    expectedVersion: version,
    displayName: displayName.optional(),
    status: z.enum(['active', 'inactive', 'closed']).optional(),
  })
  .strict()
  .refine((b) => b.displayName !== undefined || b.status !== undefined, 'nothing to change');
export type UpdateBranchInput = z.infer<typeof updateBranchBody>;

export const branchSchema = z.object({
  branchId: z.uuid(),
  branchKey,
  displayName: z.string(),
  status: z.enum(['active', 'inactive', 'closed']),
  version,
  createdAt: z.string(),
});
export type BranchDto = z.infer<typeof branchSchema>;
export const branchPageSchema = z.object({
  items: z.array(branchSchema),
  nextCursor: z.string().nullable(),
});

/** Phone member (employee self-service): phone in the body only, never in URLs or logs. */
export const provisionPhoneMemberBody = z
  .object({ phone, displayName: z.string().trim().min(2).max(120).optional() })
  .strict();
export type ProvisionPhoneMemberInput = z.infer<typeof provisionPhoneMemberBody>;

export const updateMemberBody = z
  .object({
    expectedVersion: version,
    isAdmin: z.boolean().optional(),
    status: z.enum(['active', 'suspended', 'removed']).optional(),
    displayName: z.string().trim().min(2).max(120).optional(),
  })
  .strict()
  .refine(
    (b) => b.isAdmin !== undefined || b.status !== undefined || b.displayName !== undefined,
    'nothing to change',
  );
export type UpdateMemberInput = z.infer<typeof updateMemberBody>;

export const memberSchema = z.object({
  membershipId: z.uuid(),
  status: z.enum(['invited', 'active', 'suspended', 'removed']),
  isOwner: z.boolean(),
  isAdmin: z.boolean(),
  membershipVersion: version,
  displayName: z.string().nullable(),
  /** Masked contact (e.g. `+91••••••4321`, `a•••@example.com`); never the full value. */
  contact: z.string().nullable(),
  phoneVerified: z.boolean(),
  createdAt: z.string(),
});
export type MemberDto = z.infer<typeof memberSchema>;
export const memberPageSchema = z.object({
  items: z.array(memberSchema),
  nextCursor: z.string().nullable(),
});

export const roleSchema = z.object({
  roleId: z.uuid(),
  productKey: z.string(),
  roleKey: z.string(),
  displayName: z.string(),
  mfaRequired: z.boolean(),
  ownerOnly: z.boolean(),
});
export type RoleDto = z.infer<typeof roleSchema>;
/** Subscribed products that define roles (an active access catalog), any integration mode. */
export const orgProductListSchema = z.object({
  items: z.array(z.object({ productKey: z.string(), displayName: z.string() })),
});
export type OrgProductListDto = z.infer<typeof orgProductListSchema>;
export const roleListSchema = z.object({ items: z.array(roleSchema) });
export const roleQuerySchema = z
  .object({ productKey: z.string().regex(/^[a-z][a-z0-9-]{1,47}$/) })
  .strict();

export const grantRoleBody = z
  .object({
    expectedVersion: version,
    roleId: z.uuid(),
    branchId: z.uuid().nullable(),
    expiresAt: z.iso.datetime({ offset: true }).nullable().default(null),
  })
  .strict();
export type GrantRoleInput = z.infer<typeof grantRoleBody>;

export const revokeRoleBody = z.object({ expectedVersion: version }).strict();
export type RevokeRoleInput = z.infer<typeof revokeRoleBody>;

export const grantSchema = z.object({
  membershipRoleId: z.uuid(),
  roleId: z.uuid(),
  productKey: z.string(),
  roleKey: z.string(),
  displayName: z.string(),
  branchId: z.uuid().nullable(),
  expiresAt: z.string().nullable(),
  retired: z.boolean(),
});
export type GrantDto = z.infer<typeof grantSchema>;
export const memberDetailSchema = memberSchema.extend({ grants: z.array(grantSchema) });
export type MemberDetailDto = z.infer<typeof memberDetailSchema>;

/** How employees sign in by mobile: the organization's company code (null until one is created). */
export const signInSettingsSchema = z.object({ loginCode: z.string().nullable() });
export type SignInSettingsDto = z.infer<typeof signInSettingsSchema>;

export { pageQuerySchema };
