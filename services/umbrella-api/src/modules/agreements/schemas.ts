import { z } from 'zod';
import { productKeyParams } from '../products/schemas.js';

/** Plan B3: ≤ 640 KiB decoded, so the base64 JSON body stays under the gateway's 1 MiB limit. */
export const MAX_AGREEMENT_BYTES = 640 * 1024;
export const AGREEMENT_CONTENT_TYPES = ['text/markdown', 'application/pdf'] as const;
export type AgreementContentType = (typeof AGREEMENT_CONTENT_TYPES)[number];

const agreementKey = z.string().regex(/^[a-z][a-z0-9-]{1,47}$/);
const base64 = z
  .string()
  .max(Math.ceil(MAX_AGREEMENT_BYTES / 3) * 4)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/, 'must be base64');

export const createAgreementBody = z
  .object({
    agreementKey,
    title: z.string().trim().min(3).max(200),
    contentType: z.enum(AGREEMENT_CONTENT_TYPES),
    bodyBase64: base64.min(4),
  })
  .strict();
export type CreateAgreementInput = z.infer<typeof createAgreementBody>;

export const agreementParams = productKeyParams.extend({ agreementId: z.uuid() }).strict();
export const agreementIdParams = z.object({ agreementId: z.uuid() }).strict();

export const agreementSchema = z.object({
  agreementId: z.uuid(),
  productId: z.uuid(),
  agreementKey: z.string(),
  version: z.number().int(),
  title: z.string().nullable(),
  contentType: z.enum(AGREEMENT_CONTENT_TYPES).nullable(),
  status: z.enum(['draft', 'published', 'retired']),
  bodySha256: z.string(),
  publishedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type AgreementDto = z.infer<typeof agreementSchema>;

export const agreementPageSchema = z.object({
  items: z.array(agreementSchema),
  nextCursor: z.string().nullable(),
});

/** The immutable bytes, re-verified against the stored SHA-256 before they are returned. */
export const agreementContentSchema = z.object({
  agreementId: z.uuid(),
  contentType: z.enum(AGREEMENT_CONTENT_TYPES),
  bodySha256: z.string(),
  bodyBase64: z.string(),
});
export type AgreementContentDto = z.infer<typeof agreementContentSchema>;
