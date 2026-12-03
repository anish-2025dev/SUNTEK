import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { KeysetCursor } from '@suntek/contracts';
import type { Database, ProductManifestsTable } from '@suntek/umbrella-db';
import { afterCursor, cursorTimestamp } from '../../http/pagination.js';

type Db = Kysely<Database> | Transaction<Database>;
export type ManifestRow = Selectable<ProductManifestsTable>;

/** Inserts unless the same manifest (same hash) exists; returns the stored row either way. */
export async function insertManifest(
  trx: Transaction<Database>,
  values: { productId: string; manifest: unknown; sha256: Buffer; createdBy: string },
): Promise<{ row: ManifestRow; created: boolean }> {
  const inserted = await trx
    .insertInto('umbrella.product_manifests')
    .values({
      product_id: values.productId,
      manifest: JSON.stringify(values.manifest),
      manifest_sha256: values.sha256,
      created_by: values.createdBy,
    })
    .onConflict((oc) => oc.columns(['product_id', 'manifest_sha256']).doNothing())
    .returningAll()
    .executeTakeFirst();
  if (inserted) return { row: inserted, created: true };
  const existing = await trx
    .selectFrom('umbrella.product_manifests')
    .selectAll()
    .where('product_id', '=', values.productId)
    .where('manifest_sha256', '=', values.sha256)
    .executeTakeFirstOrThrow();
  return { row: existing, created: false };
}

export async function findManifest(
  db: Db,
  productId: string,
  manifestId: string,
): Promise<ManifestRow | undefined> {
  return db
    .selectFrom('umbrella.product_manifests')
    .selectAll()
    .where('product_id', '=', productId)
    .where('manifest_id', '=', manifestId)
    .executeTakeFirst();
}

export async function listManifests(
  db: Db,
  productId: string,
  limit: number,
  cursor: KeysetCursor | undefined,
): Promise<(ManifestRow & { cursor_ts: string })[]> {
  let q = db
    .selectFrom('umbrella.product_manifests')
    .selectAll()
    .select(cursorTimestamp('created_at').as('cursor_ts'))
    .where('product_id', '=', productId)
    .orderBy('created_at', 'desc')
    .orderBy('manifest_id', 'desc')
    .limit(limit + 1);
  if (cursor) q = q.where(afterCursor('created_at', 'manifest_id', cursor, 'desc'));
  return q.execute();
}

export async function pinManifest(
  trx: Transaction<Database>,
  productId: string,
  expectedVersion: string,
  manifest: { id: string; sha256: Buffer; version: string },
) {
  return trx
    .updateTable('umbrella.products')
    .set({
      active_manifest_id: manifest.id,
      manifest_sha256: manifest.sha256,
      manifest_version: manifest.version,
      version: sql<string>`version + 1`,
      updated_at: sql<Date>`now()`,
    })
    .where('product_id', '=', productId)
    .where('version', '=', expectedVersion)
    .returningAll()
    .executeTakeFirst();
}
