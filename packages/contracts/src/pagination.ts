import { z } from 'zod';

/** Keyset pagination: opaque base64url cursor over (createdAt, id). OFFSET is forbidden. */
export const MAX_PAGE_SIZE = 100;
export const DEFAULT_PAGE_SIZE = 25;

export const pageQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
    cursor: z.string().max(200).optional(),
  })
  .strict();

export interface KeysetCursor {
  createdAt: string;
  id: string;
}

const cursorSchema = z.object({ c: z.iso.datetime({ offset: true }), i: z.uuid() }).strict();

export function encodeCursor(cursor: KeysetCursor): string {
  return Buffer.from(JSON.stringify({ c: cursor.createdAt, i: cursor.id }), 'utf8').toString(
    'base64url',
  );
}

/** Returns null for a malformed cursor; callers turn that into VALIDATION_ERROR. */
export function decodeCursor(raw: string): KeysetCursor | null {
  try {
    const parsed = cursorSchema.safeParse(
      JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')),
    );
    return parsed.success ? { createdAt: parsed.data.c, id: parsed.data.i } : null;
  } catch {
    return null;
  }
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}
