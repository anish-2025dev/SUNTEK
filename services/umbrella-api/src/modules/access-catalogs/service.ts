import { createHash } from 'node:crypto';
import type { Kysely } from 'kysely';
import {
  accessCatalogActivatedV1,
  AppError,
  canonicalJson,
  EVENT_TYPES,
  namespacedPermission,
  productAccessCatalog,
  type Page,
  type ProductAccessCatalog,
} from '@suntek/contracts';
import type { Database } from '@suntek/umbrella-db';
import { appendAudit, appendOutbox } from '@suntek/umbrella-db';
import type { AdminPrincipal } from '../../http/admin-auth.js';
import {
  requestFingerprint,
  runIdempotent,
  type IdempotentResult,
} from '../../http/idempotency.js';
import { parseCursor, toPage } from '../../http/pagination.js';
import { findProductByKey } from '../products/repository.js';
import { toProductDto } from '../products/service.js';
import type { ProductDto } from '../products/schemas.js';
import * as repo from './repository.js';
import type { ActivateCatalogInput, CatalogDto, UploadCatalogInput } from './schemas.js';

export interface CommandContext {
  idempotencyKey: string;
  requestId: string;
}

/** SHA-256 of the canonical JSON: equal catalogs always pin to the same hash. */
export function catalogSha256(catalog: ProductAccessCatalog): Buffer {
  return createHash('sha256').update(canonicalJson(catalog)).digest();
}

function toDto(r: repo.CatalogRow, activeId: string | null): CatalogDto {
  return {
    catalogId: r.catalog_id,
    productId: r.product_id,
    catalogSha256: r.catalog_sha256.toString('hex'),
    catalog: productAccessCatalog.parse(r.catalog),
    active: r.catalog_id === activeId,
    createdAt: r.created_at.toISOString(),
  };
}

async function product(db: Kysely<Database>, productKey: string, forUpdate = false) {
  const p = await findProductByKey(db, productKey, forUpdate);
  if (!p) throw new AppError('NOT_FOUND', 'Product not found');
  return p;
}

/** Stores an operator-supplied access catalog (append-only). The same catalog twice is a no-op. */
export async function uploadCatalog(
  db: Kysely<Database>,
  actor: AdminPrincipal,
  productKey: string,
  input: UploadCatalogInput,
  ctx: CommandContext,
): Promise<IdempotentResult<CatalogDto>> {
  if (input.catalog.productKey !== productKey) {
    throw new AppError('VALIDATION_ERROR', 'Catalog belongs to another product');
  }
  const sha256 = catalogSha256(input.catalog);
  return runIdempotent(
    db,
    {
      organizationId: null,
      scope: `admin:${actor.adminId}:access_catalog.upload`,
      key: ctx.idempotencyKey,
      fingerprint: requestFingerprint({ op: 'access_catalog.upload', productKey, input }),
    },
    async (trx) => {
      const p = await product(trx, productKey);
      if (p.status === 'retired') {
        throw new AppError('CONFLICT', 'Cannot add access catalogs to a retired product');
      }
      const { row, created } = await repo.insertCatalog(trx, {
        productId: p.product_id,
        catalog: input.catalog,
        sha256,
        createdBy: actor.identityId,
      });
      if (created) {
        await appendAudit(trx, {
          actorKind: 'platform_admin',
          actorIdentityId: actor.identityId,
          actionKey: 'product.access_catalog_uploaded',
          targetType: 'product_access_catalog',
          targetId: row.catalog_id,
          organizationId: null,
          productId: p.product_id,
          requestId: ctx.requestId,
          metadata: {
            sha256: sha256.toString('hex'),
            permissions: input.catalog.permissions.length,
            roles: input.catalog.roles.length,
          },
        });
      }
      return { status: created ? 201 : 200, body: toDto(row, p.active_access_catalog_id) };
    },
  );
}

export async function listCatalogs(
  db: Kysely<Database>,
  productKey: string,
  query: { limit: number; cursor?: string | undefined },
): Promise<Page<CatalogDto>> {
  const p = await product(db, productKey);
  const rows = await repo.listCatalogs(db, p.product_id, query.limit, parseCursor(query.cursor));
  return toPage(
    rows,
    query.limit,
    (r) => r.catalog_id,
    (r) => toDto(r, p.active_access_catalog_id),
  );
}

/**
 * Pins a catalog on the product and registers its namespaced permission keys. O(catalog size):
 * system roles are materialized per organization on first use (`access/materialize.ts`), so
 * activation never touches every subscribed organization in one transaction.
 */
export async function activateCatalog(
  db: Kysely<Database>,
  actor: AdminPrincipal,
  params: { productKey: string; catalogId: string },
  input: ActivateCatalogInput,
  ctx: CommandContext,
): Promise<IdempotentResult<ProductDto>> {
  return runIdempotent(
    db,
    {
      organizationId: null,
      scope: `admin:${actor.adminId}:access_catalog.activate`,
      key: ctx.idempotencyKey,
      fingerprint: requestFingerprint({ op: 'access_catalog.activate', params, input }),
    },
    async (trx) => {
      const p = await product(trx, params.productKey, true);
      if (Number(p.version) !== input.expectedVersion) {
        throw new AppError('VERSION_CONFLICT', 'Product was changed by someone else', {
          details: { currentVersion: Number(p.version) },
        });
      }
      const row = await repo.findCatalog(trx, p.product_id, params.catalogId);
      if (!row) throw new AppError('NOT_FOUND', 'Access catalog not found');
      if (p.active_access_catalog_id === row.catalog_id) {
        throw new AppError('CONFLICT', 'Access catalog is already active');
      }
      const catalog = productAccessCatalog.parse(row.catalog);
      await repo.upsertPermissions(
        trx,
        p.product_id,
        catalog.permissions.map((x) => ({
          key: namespacedPermission(p.product_key, x.key),
          description: x.description,
          ownerOnly: x.ownerOnly,
        })),
      );
      const pinned = await repo.pinCatalog(trx, p.product_id, p.version, row.catalog_id);
      if (!pinned) throw new AppError('VERSION_CONFLICT', 'Product was changed by someone else');
      await appendAudit(trx, {
        actorKind: 'platform_admin',
        actorIdentityId: actor.identityId,
        actionKey: 'product.access_catalog_activated',
        targetType: 'product_access_catalog',
        targetId: row.catalog_id,
        organizationId: null,
        productId: p.product_id,
        requestId: ctx.requestId,
        metadata: { previous: p.active_access_catalog_id, version: Number(pinned.version) },
      });
      await appendOutbox(trx, {
        aggregateType: 'product',
        aggregateId: p.product_id,
        aggregateVersion: pinned.version,
        eventType: EVENT_TYPES.accessCatalogActivated,
        payload: accessCatalogActivatedV1.parse({
          productId: p.product_id,
          productKey: p.product_key,
          catalogId: row.catalog_id,
          activatedAt: pinned.updated_at.toISOString(),
        }),
      });
      return { status: 200, body: toProductDto(pinned) };
    },
  );
}
