import { createHash } from 'node:crypto';
import type { Kysely } from 'kysely';
import {
  AppError,
  canonicalJson,
  EVENT_TYPES,
  productManifestActivatedV1,
  productUiManifest,
  type Page,
  type ProductUiManifest,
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
import type { ActivateManifestInput, ManifestDto, UploadManifestInput } from './schemas.js';

export interface CommandContext {
  idempotencyKey: string;
  requestId: string;
}

/** SHA-256 of the canonical JSON: equal manifests always pin to the same hash (plan B1). */
export function manifestSha256(manifest: ProductUiManifest): Buffer {
  return createHash('sha256').update(canonicalJson(manifest)).digest();
}

function toDto(r: repo.ManifestRow, activeId: string | null): ManifestDto {
  return {
    manifestId: r.manifest_id,
    productId: r.product_id,
    manifestSha256: r.manifest_sha256.toString('hex'),
    manifest: productUiManifest.parse(r.manifest),
    active: r.manifest_id === activeId,
    createdAt: r.created_at.toISOString(),
  };
}

async function firstPartyProduct(db: Kysely<Database>, productKey: string, forUpdate = false) {
  const product = await findProductByKey(db, productKey, forUpdate);
  if (!product) throw new AppError('NOT_FOUND', 'Product not found');
  if (product.integration_mode !== 'first_party') {
    throw new AppError('CONFLICT', 'Only first-party products have shell manifests');
  }
  return product;
}

/** Stores an operator-supplied manifest (append-only). Uploading the same manifest twice is a no-op. */
export async function uploadManifest(
  db: Kysely<Database>,
  actor: AdminPrincipal,
  productKey: string,
  input: UploadManifestInput,
  ctx: CommandContext,
): Promise<IdempotentResult<ManifestDto>> {
  if (input.manifest.productKey !== productKey) {
    throw new AppError('VALIDATION_ERROR', 'Manifest belongs to another product');
  }
  const sha256 = manifestSha256(input.manifest);
  return runIdempotent(
    db,
    {
      organizationId: null,
      scope: `admin:${actor.adminId}:manifest.upload`,
      key: ctx.idempotencyKey,
      fingerprint: requestFingerprint({ op: 'manifest.upload', productKey, input }),
    },
    async (trx) => {
      const product = await firstPartyProduct(trx, productKey);
      if (product.status === 'retired') {
        throw new AppError('CONFLICT', 'Cannot add manifests to a retired product');
      }
      const { row, created } = await repo.insertManifest(trx, {
        productId: product.product_id,
        manifest: input.manifest,
        sha256,
        createdBy: actor.identityId,
      });
      if (created) {
        await appendAudit(trx, {
          actorKind: 'platform_admin',
          actorIdentityId: actor.identityId,
          actionKey: 'product.manifest_uploaded',
          targetType: 'product_manifest',
          targetId: row.manifest_id,
          organizationId: null,
          productId: product.product_id,
          requestId: ctx.requestId,
          metadata: { sha256: sha256.toString('hex'), version: input.manifest.version },
        });
      }
      return { status: created ? 201 : 200, body: toDto(row, product.active_manifest_id) };
    },
  );
}

export async function listManifests(
  db: Kysely<Database>,
  productKey: string,
  query: { limit: number; cursor?: string | undefined },
): Promise<Page<ManifestDto>> {
  const product = await firstPartyProduct(db, productKey);
  const rows = await repo.listManifests(
    db,
    product.product_id,
    query.limit,
    parseCursor(query.cursor),
  );
  return toPage(
    rows,
    query.limit,
    (r) => r.manifest_id,
    (r) => toDto(r, product.active_manifest_id),
  );
}

/** Pins a manifest on the product (what every shell loads next). Version-checked and published. */
export async function activateManifest(
  db: Kysely<Database>,
  actor: AdminPrincipal,
  params: { productKey: string; manifestId: string },
  input: ActivateManifestInput,
  ctx: CommandContext,
): Promise<IdempotentResult<ProductDto>> {
  return runIdempotent(
    db,
    {
      organizationId: null,
      scope: `admin:${actor.adminId}:manifest.activate`,
      key: ctx.idempotencyKey,
      fingerprint: requestFingerprint({ op: 'manifest.activate', params, input }),
    },
    async (trx) => {
      const product = await firstPartyProduct(trx, params.productKey, true);
      if (Number(product.version) !== input.expectedVersion) {
        throw new AppError('VERSION_CONFLICT', 'Product was changed by someone else', {
          details: { currentVersion: Number(product.version) },
        });
      }
      const manifest = await repo.findManifest(trx, product.product_id, params.manifestId);
      if (!manifest) throw new AppError('NOT_FOUND', 'Manifest not found');
      if (product.active_manifest_id === manifest.manifest_id) {
        throw new AppError('CONFLICT', 'Manifest is already active');
      }
      const parsed = productUiManifest.parse(manifest.manifest);
      const row = await repo.pinManifest(trx, product.product_id, product.version, {
        id: manifest.manifest_id,
        sha256: manifest.manifest_sha256,
        version: parsed.version,
      });
      if (!row) throw new AppError('VERSION_CONFLICT', 'Product was changed by someone else');
      await appendAudit(trx, {
        actorKind: 'platform_admin',
        actorIdentityId: actor.identityId,
        actionKey: 'product.manifest_activated',
        targetType: 'product_manifest',
        targetId: manifest.manifest_id,
        organizationId: null,
        productId: product.product_id,
        requestId: ctx.requestId,
        metadata: {
          previous: product.active_manifest_id,
          version: Number(row.version),
          uiVersion: parsed.version,
        },
      });
      await appendOutbox(trx, {
        aggregateType: 'product',
        aggregateId: product.product_id,
        aggregateVersion: row.version,
        eventType: EVENT_TYPES.productManifestActivated,
        payload: productManifestActivatedV1.parse({
          productId: product.product_id,
          productKey: product.product_key,
          manifestId: manifest.manifest_id,
          manifestSha256: manifest.manifest_sha256.toString('hex'),
          version: Number(row.version),
          activatedAt: row.updated_at.toISOString(),
        }),
      });
      return { status: 200, body: toProductDto(row) };
    },
  );
}
