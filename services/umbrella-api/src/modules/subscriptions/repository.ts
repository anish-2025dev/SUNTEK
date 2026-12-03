import { sql, type Insertable, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { KeysetCursor } from '@suntek/contracts';
import type { Database, SubscriptionHistoryTable, SubscriptionsTable } from '@suntek/umbrella-db';
import { afterCursor, cursorTimestamp } from '../../http/pagination.js';

type Db = Kysely<Database> | Transaction<Database>;
export type SubscriptionRow = Selectable<SubscriptionsTable>;

export interface CatalogEntry {
  product_id: string;
  product_key: string;
  product_status: 'draft' | 'active' | 'maintenance' | 'retired';
  plan_id: string;
  plan_key: string;
  plan_active: boolean;
  trial_days: number;
}

/** Resolves (productKey, planKey) pairs in one query (no N+1). */
export async function resolveCatalog(
  db: Db,
  pairs: readonly { productKey: string; planKey: string }[],
): Promise<CatalogEntry[]> {
  if (pairs.length === 0) return [];
  return db
    .selectFrom('umbrella.products as p')
    .innerJoin('umbrella.product_plans as pl', 'pl.product_id', 'p.product_id')
    .select([
      'p.product_id',
      'p.product_key',
      'p.status as product_status',
      'pl.plan_id',
      'pl.plan_key',
      'pl.is_active as plan_active',
      'pl.trial_days',
    ])
    .where((eb) =>
      eb.or(
        pairs.map((x) =>
          eb.and([eb('p.product_key', '=', x.productKey), eb('pl.plan_key', '=', x.planKey)]),
        ),
      ),
    )
    .execute();
}

export async function databaseNow(db: Db): Promise<Date> {
  const r = await sql<{ now: Date }>`select now() as now`.execute(db);
  const row = r.rows[0];
  if (!row) throw new Error('now() returned no row');
  return row.now;
}

export async function insertSubscriptions(
  trx: Db,
  rows: Insertable<SubscriptionsTable>[],
): Promise<SubscriptionRow[]> {
  return trx.insertInto('umbrella.subscriptions').values(rows).returningAll().execute();
}

export async function insertHistory(
  trx: Db,
  rows: Insertable<SubscriptionHistoryTable>[],
): Promise<void> {
  if (rows.length === 0) return;
  await trx.insertInto('umbrella.subscription_history').values(rows).execute();
}

export interface LockedSubscription extends SubscriptionRow {
  product_key: string;
  default_retention_days: number;
  grace_days: number;
  read_only_days: number;
  db_now: Date;
}

/**
 * `SELECT … FOR UPDATE OF s`: serialises concurrent toggles on one subscription. Callers hold the
 * lock only for in-database work and never across network I/O (CLAUDE.md §3).
 */
export async function lockSubscription(
  trx: Transaction<Database>,
  organizationId: string,
  productKey: string,
): Promise<LockedSubscription | undefined> {
  return trx
    .selectFrom('umbrella.subscriptions as s')
    .innerJoin('umbrella.products as p', 'p.product_id', 's.product_id')
    .innerJoin('umbrella.product_plans as pl', (j) =>
      j.onRef('pl.plan_id', '=', 's.plan_id').onRef('pl.product_id', '=', 's.product_id'),
    )
    .selectAll('s')
    .select([
      'p.product_key',
      'p.default_retention_days',
      'pl.grace_days',
      'pl.read_only_days',
      sql<Date>`now()`.as('db_now'),
    ])
    .where('s.organization_id', '=', organizationId)
    .where('p.product_key', '=', productKey)
    .forUpdate('s')
    .executeTakeFirst();
}

export async function updateSubscription(
  trx: Transaction<Database>,
  subscriptionId: string,
  expectedVersion: string,
  values: Partial<Insertable<SubscriptionsTable>>,
): Promise<SubscriptionRow | undefined> {
  return trx
    .updateTable('umbrella.subscriptions')
    .set({ ...values, version: sql<string>`version + 1`, changed_at: sql<Date>`now()` })
    .where('subscription_id', '=', subscriptionId)
    .where('version', '=', expectedVersion)
    .returningAll()
    .executeTakeFirst();
}

export async function listOrgSubscriptions(
  db: Db,
  organizationId: string,
): Promise<(SubscriptionRow & { product_key: string; plan_key: string })[]> {
  return db
    .selectFrom('umbrella.subscriptions as s')
    .innerJoin('umbrella.products as p', 'p.product_id', 's.product_id')
    .innerJoin('umbrella.product_plans as pl', 'pl.plan_id', 's.plan_id')
    .selectAll('s')
    .select(['p.product_key', 'pl.plan_key'])
    .where('s.organization_id', '=', organizationId)
    .orderBy('p.product_key')
    .limit(500)
    .execute();
}

export type HistoryRow = Selectable<SubscriptionHistoryTable> & { cursor_ts: string };

export async function listHistory(
  db: Db,
  organizationId: string,
  productId: string,
  limit: number,
  cursor: KeysetCursor | undefined,
): Promise<HistoryRow[]> {
  let q = db
    .selectFrom('umbrella.subscription_history')
    .selectAll()
    .select(cursorTimestamp('created_at').as('cursor_ts'))
    .where('organization_id', '=', organizationId)
    .where('product_id', '=', productId)
    .orderBy('created_at', 'desc')
    .orderBy('history_id', 'desc')
    .limit(limit + 1);
  if (cursor) q = q.where(afterCursor('created_at', 'history_id', cursor, 'desc'));
  return q.execute();
}

export async function findProductIdForOrg(
  db: Db,
  organizationId: string,
  productKey: string,
): Promise<string | undefined> {
  const r = await db
    .selectFrom('umbrella.subscriptions as s')
    .innerJoin('umbrella.products as p', 'p.product_id', 's.product_id')
    .select('s.product_id')
    .where('s.organization_id', '=', organizationId)
    .where('p.product_key', '=', productKey)
    .executeTakeFirst();
  return r?.product_id;
}

/** Locks the organization row (FOR SHARE) so it cannot be closed while a subscription is added. */
export async function findOrganizationForShare(
  trx: Transaction<Database>,
  organizationId: string,
): Promise<{ organization_id: string; status: string } | undefined> {
  return trx
    .selectFrom('umbrella.organizations')
    .select(['organization_id', 'status'])
    .where('organization_id', '=', organizationId)
    .forShare()
    .executeTakeFirst();
}

export async function insertLegalHoldEvent(
  trx: Transaction<Database>,
  v: { subscription_id: string; enabled: boolean; reason: string; actor_identity_id: string },
): Promise<void> {
  await trx.insertInto('umbrella.legal_hold_history').values(v).execute();
}
