import { sql, type Kysely, type Transaction } from 'kysely';
import {
  namespacedPermission,
  productAccessCatalog,
  type ProductAccessCatalog,
} from '@suntek/contracts';
import type { Database } from '@suntek/umbrella-db';

type Db = Kysely<Database> | Transaction<Database>;

/** Catalog rows are immutable (append-only), so parsed catalogs are cached by id for the process. */
const cache = new Map<string, ProductAccessCatalog>();
const CACHE_MAX = 64;

export async function loadCatalog(db: Db, catalogId: string): Promise<ProductAccessCatalog> {
  const hit = cache.get(catalogId);
  if (hit) return hit;
  const row = await db
    .selectFrom('umbrella.product_access_catalogs')
    .select('catalog')
    .where('catalog_id', '=', catalogId)
    .executeTakeFirstOrThrow();
  const parsed = productAccessCatalog.parse(row.catalog);
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value ?? '');
  cache.set(catalogId, parsed);
  return parsed;
}

export interface CatalogProduct {
  product_id: string;
  product_key: string;
  active_access_catalog_id: string | null;
}

async function upToDate(db: Db, organizationId: string, p: CatalogProduct, catalogId: string) {
  const r = await db
    .selectFrom('umbrella.roles')
    .select([
      sql<number>`count(*)::int`.as('total'),
      sql<number>`count(*) filter (where catalog_id = ${catalogId})::int`.as('current'),
    ])
    .where('organization_id', '=', organizationId)
    .where('product_id', '=', p.product_id)
    .where('is_system', '=', true)
    .where('retired_at', 'is', null)
    .executeTakeFirstOrThrow();
  return r.total > 0 && r.total === r.current;
}

/**
 * Materializes the product's system roles in one organization from the active catalog (control
 * role). Lazy and idempotent: a cheap indexed check first; otherwise one short transaction under a
 * per-(org, product) advisory lock re-checks, upserts roles, retires roles the catalog dropped and
 * replaces their permission sets. Concurrent callers serialize on the lock and the second no-ops.
 */
export async function ensureSystemRoles(
  control: Kysely<Database>,
  organizationId: string,
  p: CatalogProduct,
): Promise<ProductAccessCatalog | null> {
  const catalogId = p.active_access_catalog_id;
  if (!catalogId) return null;
  const catalog = await loadCatalog(control, catalogId);
  if (await upToDate(control, organizationId, p, catalogId)) return catalog;
  await control.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`umbrella.roles:${organizationId}:${p.product_id}`}, 0))`.execute(
      trx,
    );
    if (await upToDate(trx, organizationId, p, catalogId)) return;
    const roles = await trx
      .insertInto('umbrella.roles')
      .values(
        catalog.roles.map((r) => ({
          organization_id: organizationId,
          product_id: p.product_id,
          role_key: r.key,
          display_name: r.displayName,
          is_system: true,
          mfa_required: r.mfaRequired,
          owner_only: r.ownerOnly,
          catalog_id: catalogId,
        })),
      )
      .onConflict((oc) =>
        oc.columns(['organization_id', 'product_id', 'role_key']).doUpdateSet((eb) => ({
          display_name: eb.ref('excluded.display_name'),
          mfa_required: eb.ref('excluded.mfa_required'),
          owner_only: eb.ref('excluded.owner_only'),
          catalog_id: eb.ref('excluded.catalog_id'),
          retired_at: null,
        })),
      )
      .returning(['role_id', 'role_key'])
      .execute();
    await trx
      .updateTable('umbrella.roles')
      .set({ retired_at: sql<Date>`now()` })
      .where('organization_id', '=', organizationId)
      .where('product_id', '=', p.product_id)
      .where('is_system', '=', true)
      .where('retired_at', 'is', null)
      .where((eb) => eb.or([eb('catalog_id', 'is', null), eb('catalog_id', '!=', catalogId)]))
      .execute();
    const ids = roles.map((r) => r.role_id);
    await trx.deleteFrom('umbrella.role_permissions').where('role_id', 'in', ids).execute();
    const byKey = new Map(roles.map((r) => [r.role_key, r.role_id]));
    const rows = catalog.roles.flatMap((r) =>
      r.permissions.map((k) => ({
        organization_id: organizationId,
        product_id: p.product_id,
        role_id: byKey.get(r.key) ?? '',
        permission_key: namespacedPermission(p.product_key, k),
      })),
    );
    if (rows.length > 0) await trx.insertInto('umbrella.role_permissions').values(rows).execute();
  });
  return catalog;
}
