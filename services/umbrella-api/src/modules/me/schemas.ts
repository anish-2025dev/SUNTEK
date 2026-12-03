import { z } from 'zod';
import { productUiManifest } from '@suntek/contracts';
import { AGREEMENT_CONTENT_TYPES } from '../agreements/schemas.js';

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

export const workspaceProductSchema = z.object({
  productKey: z.string(),
  displayName: z.string(),
  state: z.string(),
  access: z.enum(['full', 'read', 'none']),
  maintenance: z.boolean(),
  agreementPending: z.boolean(),
  /** Operator-pinned UI manifest (D20); null until one is activated. */
  manifest: productUiManifest.nullable(),
  manifestSha256: z.string().nullable(),
});

export const workspaceSchema = z.object({
  organization: z.object({
    organizationId: z.uuid(),
    displayName: z.string(),
    status: z.string(),
  }),
  member: z.object({
    membershipId: z.uuid(),
    isOwner: z.boolean(),
    isAdmin: z.boolean(),
    mfa: z.boolean(),
  }),
  products: z.array(workspaceProductSchema),
  pendingAgreementCount: z.number().int().nonnegative(),
});
export type WorkspaceDto = z.infer<typeof workspaceSchema>;

export const memberAgreementSchema = z.object({
  agreementId: z.uuid(),
  productKey: z.string(),
  productDisplayName: z.string(),
  agreementKey: z.string(),
  version: z.number().int(),
  title: z.string().nullable(),
  contentType: z.enum(AGREEMENT_CONTENT_TYPES).nullable(),
  bodySha256: sha256Hex,
  publishedAt: z.string().nullable(),
  acceptedAt: z.string().nullable(),
});
export type MemberAgreementDto = z.infer<typeof memberAgreementSchema>;

export const memberAgreementListSchema = z.object({ items: z.array(memberAgreementSchema) });

export const memberAgreementParams = z.object({ agreementId: z.uuid() }).strict();

export const acceptAgreementBody = z
  .object({
    /** The SHA-256 of the bytes the owner was shown: acceptance binds to exactly that text. */
    acceptedSha256: sha256Hex,
  })
  .strict();
export type AcceptAgreementInput = z.infer<typeof acceptAgreementBody>;

export const acceptanceSchema = z.object({
  agreementId: z.uuid(),
  acceptedAt: z.string(),
  acceptedSha256: sha256Hex,
});
export type AcceptanceDto = z.infer<typeof acceptanceSchema>;
