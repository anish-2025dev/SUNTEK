import type { Transaction } from 'kysely';
import type { Database } from '@__PRODUCT_KEY__/__short__-db';

export interface BranchRow {
  branch_id: string;
  branch_key: string;
  status: 'active' | 'inactive' | 'closed';
}

/**
 * Keyset page of the organization's branch projection, ordered by branch id. Runs inside the caller's
 * tenant transaction; RLS limits it to that organization (primary key `(organization_id, branch_id)`).
 */
export async function listBranches(
  trx: Transaction<Database>,
  after: string | null,
  limit: number,
): Promise<BranchRow[]> {
  let q = trx
    .selectFrom('__short__.branch_refs')
    .select(['branch_id', 'branch_key', 'status'])
    .orderBy('branch_id')
    .limit(limit + 1);
  if (after) q = q.where('branch_id', '>', after);
  return q.execute();
}
