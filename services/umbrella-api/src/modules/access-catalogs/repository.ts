import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { KeysetCursor } from '@suntek/contracts';
import type { Database, ProductAccessCatalogsTable } from '@suntek/umbrella-db';
import { afterCursor, cursorTimestamp } from '../../http/pagination.js';

type Db = Kysely<Database> | Transaction<Database>;
export type CatalogRow = Selectable<ProductAccessCatalogsTable>;

/** Inserts unless the same catalog (same hash) exists; returns the stored row either way. */
export async function insertCatalog(
  trx: Transaction<Database>,
  values: { productId: string; catalog: unknown; sha256: Buffer; createdBy: string },
): Promise<{ row: CatalogRow; created: boolean }> {
  const inserted = await trx
    .insertInto('umbrella.product_access_catalogs')
    .values({
      product_id: values.productId,
      catalog: JSON.stringify(values.catalog),
      catalog_sha256: values.sha256,
      created_by: values.createdBy,
    })
    .onConflict((oc) => oc.columns(['product_id', 'catalog_sha256']).doNothing())
    .returningAll()
    .executeTakeFirst();
  if (inserted) return { row: inserted, created: true };
  const existing = await trx
    .selectFrom('umbrella.product_access_catalogs')
    .selectAll()
    .where('product_id', '=', values.productId)
    .where('catalog_sha256', '=', values.sha256)
    .executeTakeFirstOrThrow();
  return { row: existing, created: false };
}

export async function findCatalog(
  db: Db,
  productId: string,
  catalogId: string,
): Promise<CatalogRow | undefined> {
  return db
    .selectFrom('umbrella.product_access_catalogs')
    .selectAll()
    .where('product_id', '=', productId)
    .where('catalog_id', '=', catalogId)
    .executeTakeFirst();
}

export async function listCatalogs(
  db: Db,
  productId: string,
  limit: number,
  cursor: KeysetCursor | undefined,
): Promise<(CatalogRow & { cursor_ts: string })[]> {
  let q = db
    .selectFrom('umbrella.product_access_catalogs')
    .selectAll()
    .select(cursorTimestamp('created_at').as('cursor_ts'))
    .where('product_id', '=', productId)
    .orderBy('created_at', 'desc')
    .orderBy('catalog_id', 'desc')
    .limit(limit + 1);
  if (cursor) q = q.where(afterCursor('created_at', 'catalog_id', cursor, 'desc'));
  return q.execute();
}

/** Upserts the product's namespaced permission keys (global table, bounded by the catalog size). */
export async function upsertPermissions(
  trx: Transaction<Database>,
  productId: string,
  rows: readonly { key: string; description: string; ownerOnly: boolean }[],
): Promise<void> {
  if (rows.length === 0) return;
  await trx
    .insertInto('umbrella.permissions')
    .values(
      rows.map((r) => ({
        permission_key: r.key,
        description: r.description,
        product_id: productId,
        owner_only: r.ownerOnly,
      })),
    )
    .onConflict((oc) =>
      oc.column('permission_key').doUpdateSet((eb) => ({
        description: eb.ref('excluded.description'),
        owner_only: eb.ref('excluded.owner_only'),
      })),
    )
    .execute();
}

export async function pinCatalog(
  trx: Transaction<Database>,
  productId: string,
  expectedVersion: string,
  catalogId: string,
) {
  return trx
    .updateTable('umbrella.products')
    .set({
      active_access_catalog_id: catalogId,
      version: sql<string>`version + 1`,
      updated_at: sql<Date>`now()`,
    })
    .where('product_id', '=', productId)
    .where('version', '=', expectedVersion)
    .returningAll()
    .executeTakeFirst();
}
