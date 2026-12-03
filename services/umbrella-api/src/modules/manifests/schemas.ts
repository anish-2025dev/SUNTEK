import { z } from 'zod';
import { productUiManifest } from '@suntek/contracts';
import { productKeyParams } from '../products/schemas.js';

export const manifestParams = productKeyParams.extend({ manifestId: z.uuid() }).strict();

/** The manifest exactly as the product's CI produced it (strict schema, plan C6). */
export const uploadManifestBody = z.object({ manifest: productUiManifest }).strict();
export type UploadManifestInput = z.infer<typeof uploadManifestBody>;

export const activateManifestBody = z
  .object({
    /** Product version (optimistic concurrency on the product row). */
    expectedVersion: z.number().int().positive(),
  })
  .strict();
export type ActivateManifestInput = z.infer<typeof activateManifestBody>;

export const manifestSchema = z.object({
  manifestId: z.uuid(),
  productId: z.uuid(),
  manifestSha256: z.string(),
  manifest: productUiManifest,
  active: z.boolean(),
  createdAt: z.string(),
});
export type ManifestDto = z.infer<typeof manifestSchema>;

export const manifestPageSchema = z.object({
  items: z.array(manifestSchema),
  nextCursor: z.string().nullable(),
});
