import type { Kysely } from 'kysely';
import { AppError } from '@suntek/contracts';
import { isUuid, withTenant } from '@suntek/tenant-db';
import type { Database } from '@__PRODUCT_KEY__/__short__-db';
import { listBranches } from './repository.js';
import type { BranchPage } from './schemas.js';

/** Cursor = base64url of the last branch id (opaque to clients; never PII). */
function decode(cursor: string | undefined): string | null {
  if (cursor === undefined) return null;
  const id = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!isUuid(id)) throw new AppError('VALIDATION_ERROR', 'Invalid cursor');
  return id;
}

export async function branchPage(
  db: Kysely<Database>,
  organizationId: string,
  query: { limit: number; cursor?: string | undefined },
): Promise<BranchPage> {
  const after = decode(query.cursor);
  const rows = await withTenant(db, organizationId, (trx) => listBranches(trx, after, query.limit));
  const items = rows.slice(0, query.limit);
  const last = items.at(-1);
  return {
    items: items.map((r) => ({ branchId: r.branch_id, branchKey: r.branch_key, status: r.status })),
    nextCursor:
      rows.length > query.limit && last
        ? Buffer.from(last.branch_id, 'utf8').toString('base64url')
        : null,
  };
}
