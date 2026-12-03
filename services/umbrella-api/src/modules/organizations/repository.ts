import { sql, type Insertable, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { KeysetCursor } from '@suntek/contracts';
import type {
  BranchesTable,
  CustomersTable,
  Database,
  InvitesTable,
  LegalEntitiesTable,
  OrganizationsTable,
} from '@suntek/umbrella-db';
import { afterCursor, cursorTimestamp } from '../../http/pagination.js';

type Db = Kysely<Database> | Transaction<Database>;
export type OrganizationRow = Selectable<OrganizationsTable>;

export async function insertCustomer(trx: Db, v: Insertable<CustomersTable>): Promise<void> {
  await trx.insertInto('umbrella.customers').values(v).execute();
}

export async function insertLegalEntity(
  trx: Db,
  v: Insertable<LegalEntitiesTable>,
): Promise<string> {
  const r = await trx
    .insertInto('umbrella.legal_entities')
    .values(v)
    .returning('legal_entity_id')
    .executeTakeFirstOrThrow();
  return r.legal_entity_id;
}

export async function insertOrganization(
  trx: Db,
  v: Insertable<OrganizationsTable>,
): Promise<OrganizationRow> {
  return trx
    .insertInto('umbrella.organizations')
    .values(v)
    .returningAll()
    .executeTakeFirstOrThrow();
}

export async function insertBranch(trx: Db, v: Insertable<BranchesTable>): Promise<string> {
  const r = await trx
    .insertInto('umbrella.branches')
    .values(v)
    .returning('branch_id')
    .executeTakeFirstOrThrow();
  return r.branch_id;
}

export async function insertInvite(
  trx: Db,
  v: Insertable<InvitesTable>,
): Promise<{ invite_id: string; expires_at: Date }> {
  return trx
    .insertInto('umbrella.invites')
    .values(v)
    .returning(['invite_id', 'expires_at'])
    .executeTakeFirstOrThrow();
}

export async function listOrganizations(
  db: Db,
  limit: number,
  cursor: KeysetCursor | undefined,
): Promise<(OrganizationRow & { cursor_ts: string })[]> {
  let q = db
    .selectFrom('umbrella.organizations')
    .selectAll()
    .select(cursorTimestamp('created_at').as('cursor_ts'))
    .orderBy('created_at', 'asc')
    .orderBy('organization_id', 'asc')
    .limit(limit + 1);
  if (cursor) q = q.where(afterCursor('created_at', 'organization_id', cursor, 'asc'));
  return q.execute();
}

export async function findOrganization(
  db: Db,
  organizationId: string,
): Promise<(OrganizationRow & { customer_display_name: string }) | undefined> {
  return db
    .selectFrom('umbrella.organizations as o')
    .innerJoin('umbrella.customers as c', 'c.customer_id', 'o.customer_id')
    .selectAll('o')
    .select('c.display_name as customer_display_name')
    .where('o.organization_id', '=', organizationId)
    .executeTakeFirst();
}

/**
 * Row lock for a status change. `FOR NO KEY UPDATE`, not `FOR UPDATE`: the same transaction already
 * holds `FOR KEY SHARE` on this row through the idempotency record's foreign key, and upgrading to
 * `FOR UPDATE` deadlocks concurrent callers (regression: parallel suspensions).
 */
export async function lockOrganization(
  trx: Transaction<Database>,
  organizationId: string,
): Promise<OrganizationRow | undefined> {
  return trx
    .selectFrom('umbrella.organizations')
    .selectAll()
    .where('organization_id', '=', organizationId)
    .forNoKeyUpdate()
    .executeTakeFirst();
}

export async function updateOrganizationStatus(
  trx: Transaction<Database>,
  organizationId: string,
  expectedVersion: string,
  status: 'active' | 'suspended',
  reasonCode: string,
): Promise<OrganizationRow | undefined> {
  return trx
    .updateTable('umbrella.organizations')
    .set({
      status,
      status_reason_code: reasonCode,
      status_changed_at: sql<Date>`now()`,
      version: sql<string>`version + 1`,
    })
    .where('organization_id', '=', organizationId)
    .where('version', '=', expectedVersion)
    .returningAll()
    .executeTakeFirst();
}

/**
 * Revokes every live organization-scoped session (index `sessions_org_active_idx`). Column-limited
 * grant: the control role can only see `sid`/`organization_id`/`revoked_at` and mark rows revoked.
 */
export async function revokeOrganizationSessions(
  trx: Transaction<Database>,
  organizationId: string,
): Promise<string[]> {
  const rows = await trx
    .updateTable('identity.sessions')
    .set({
      revoked_at: sql<Date>`now()`,
      revoke_reason: 'organization_suspended',
      refresh_token_hash: null,
    })
    .where('organization_id', '=', organizationId)
    .where('revoked_at', 'is', null)
    .returning('sid')
    .execute();
  return rows.map((r) => r.sid);
}
