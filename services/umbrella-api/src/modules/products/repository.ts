import { sql, type Insertable, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { KeysetCursor } from '@suntek/contracts';
import type {
  Database,
  ProductPlansTable,
  ProductsTable,
  TelemetryMetricCatalogTable,
} from '@suntek/umbrella-db';
import { afterCursor, cursorTimestamp } from '../../http/pagination.js';

type Db = Kysely<Database> | Transaction<Database>;
export type ProductRow = Selectable<ProductsTable>;
export type PlanRow = Selectable<ProductPlansTable>;
export type MetricRow = Selectable<TelemetryMetricCatalogTable>;

export async function insertProduct(
  trx: Db,
  values: Insertable<ProductsTable>,
): Promise<ProductRow> {
  return trx
    .insertInto('umbrella.products')
    .values(values)
    .returningAll()
    .executeTakeFirstOrThrow();
}

export async function findProductByKey(
  db: Db,
  productKey: string,
  forUpdate = false,
): Promise<ProductRow | undefined> {
  const q = db.selectFrom('umbrella.products').selectAll().where('product_key', '=', productKey);
  return (forUpdate ? q.forNoKeyUpdate() : q).executeTakeFirst();
}

export async function listProducts(
  db: Db,
  limit: number,
  cursor: KeysetCursor | undefined,
): Promise<(ProductRow & { cursor_ts: string })[]> {
  let q = db
    .selectFrom('umbrella.products')
    .selectAll()
    .select(cursorTimestamp('created_at').as('cursor_ts'))
    .orderBy('created_at', 'asc')
    .orderBy('product_id', 'asc')
    .limit(limit + 1);
  if (cursor) q = q.where(afterCursor('created_at', 'product_id', cursor, 'asc'));
  return q.execute();
}

export async function updateProductStatus(
  trx: Db,
  productId: string,
  expectedVersion: string,
  status: ProductRow['status'],
): Promise<ProductRow | undefined> {
  return trx
    .updateTable('umbrella.products')
    .set({ status, version: sql<string>`version + 1` })
    .where('product_id', '=', productId)
    .where('version', '=', expectedVersion)
    .returningAll()
    .executeTakeFirst();
}

export async function insertPlan(trx: Db, values: Insertable<ProductPlansTable>): Promise<PlanRow> {
  return trx
    .insertInto('umbrella.product_plans')
    .values(values)
    .returningAll()
    .executeTakeFirstOrThrow();
}

/** Plans per product are a small, bounded catalog (capped by MAX_PLANS_PER_PRODUCT). */
export const MAX_PLANS_PER_PRODUCT = 200;

export async function listPlans(db: Db, productId: string): Promise<PlanRow[]> {
  return db
    .selectFrom('umbrella.product_plans')
    .selectAll()
    .where('product_id', '=', productId)
    .orderBy('created_at', 'asc')
    .orderBy('plan_id', 'asc')
    .limit(MAX_PLANS_PER_PRODUCT)
    .execute();
}

export async function countPlans(db: Db, productId: string): Promise<number> {
  const r = await db
    .selectFrom('umbrella.product_plans')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('product_id', '=', productId)
    .executeTakeFirstOrThrow();
  return Number(r.n);
}

export async function insertMetric(
  trx: Db,
  values: Insertable<TelemetryMetricCatalogTable>,
): Promise<MetricRow> {
  return trx
    .insertInto('umbrella.telemetry_metric_catalog')
    .values(values)
    .returningAll()
    .executeTakeFirstOrThrow();
}
