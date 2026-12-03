import { z } from 'zod';
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from '@suntek/contracts';

export const branchListQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
    cursor: z.string().max(64).optional(),
  })
  .strict();

export const branchSchema = z
  .object({
    branchId: z.uuid(),
    branchKey: z.string(),
    status: z.enum(['active', 'inactive', 'closed']),
  })
  .strict();

export const branchPageSchema = z
  .object({ items: z.array(branchSchema), nextCursor: z.string().nullable() })
  .strict();
export type BranchPage = z.infer<typeof branchPageSchema>;
