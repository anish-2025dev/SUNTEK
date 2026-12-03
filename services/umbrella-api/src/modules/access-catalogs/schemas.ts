import { z } from 'zod';
import { productAccessCatalog } from '@suntek/contracts';
import { productKeyParams } from '../products/schemas.js';

export const catalogParams = productKeyParams.extend({ catalogId: z.uuid() }).strict();

/** The catalog exactly as the product's CI produced it (strict schema, plan sprint-5 A2). */
export const uploadCatalogBody = z.object({ catalog: productAccessCatalog }).strict();
export type UploadCatalogInput = z.infer<typeof uploadCatalogBody>;

export const activateCatalogBody = z
  .object({ expectedVersion: z.number().int().positive() })
  .strict();
export type ActivateCatalogInput = z.infer<typeof activateCatalogBody>;

export const catalogSchema = z.object({
  catalogId: z.uuid(),
  productId: z.uuid(),
  catalogSha256: z.string(),
  catalog: productAccessCatalog,
  active: z.boolean(),
  createdAt: z.string(),
});
export type CatalogDto = z.infer<typeof catalogSchema>;

export const catalogPageSchema = z.object({
  items: z.array(catalogSchema),
  nextCursor: z.string().nullable(),
});
