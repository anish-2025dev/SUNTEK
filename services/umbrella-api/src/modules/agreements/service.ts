import { createHash } from 'node:crypto';
import type { Kysely } from 'kysely';
import { AppError, agreementPublishedV1, EVENT_TYPES, type Page } from '@suntek/contracts';
import type { IObjectStore } from '@suntek/object-store';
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
import * as repo from './repository.js';
import {
  MAX_AGREEMENT_BYTES,
  type AgreementContentDto,
  type AgreementContentType,
  type AgreementDto,
  type CreateAgreementInput,
} from './schemas.js';

export interface CommandContext {
  idempotencyKey: string;
  requestId: string;
}

export function toAgreementDto(r: repo.AgreementRow): AgreementDto {
  return {
    agreementId: r.agreement_id,
    productId: r.product_id,
    agreementKey: r.agreement_key,
    version: r.version,
    title: r.title,
    contentType: r.content_type,
    status: r.status,
    bodySha256: r.body_sha256.toString('hex'),
    publishedAt: r.published_at ? r.published_at.toISOString() : null,
    createdAt: r.created_at.toISOString(),
  };
}

function requireStore(store: IObjectStore | undefined): IObjectStore {
  if (!store) throw new AppError('DEPENDENCY_UNAVAILABLE', 'Agreement storage is not configured');
  return store;
}

/** Storage I/O (always outside a transaction): any adapter failure is a retryable 503. */
async function storage<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError('DEPENDENCY_UNAVAILABLE', 'Agreement storage is unavailable', {
      cause: err,
    });
  }
}

/** Decodes and checks the bytes: exact base64, size, and the declared type's signature. */
export function decodeAgreementBody(input: {
  contentType: AgreementContentType;
  bodyBase64: string;
}): Buffer {
  const body = Buffer.from(input.bodyBase64, 'base64');
  if (body.length === 0 || body.toString('base64') !== input.bodyBase64) {
    throw new AppError('VALIDATION_ERROR', 'Agreement body is not canonical base64');
  }
  if (body.length > MAX_AGREEMENT_BYTES)
    throw new AppError('PAYLOAD_TOO_LARGE', 'Agreement too large');
  if (input.contentType === 'application/pdf') {
    if (body.subarray(0, 5).toString('latin1') !== '%PDF-') {
      throw new AppError('VALIDATION_ERROR', 'Agreement body is not a PDF document');
    }
  } else {
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(body);
    } catch {
      throw new AppError('VALIDATION_ERROR', 'Agreement text is not valid UTF-8');
    }
    if (text.includes('\u0000'))
      throw new AppError('VALIDATION_ERROR', 'Agreement text has NUL bytes');
  }
  return body;
}

/** Content-addressed, immutable key: identical bytes map to the same object (plan C1). */
export function agreementObjectKey(productId: string, agreementKey: string, sha256Hex: string) {
  return `agreements/${productId}/${agreementKey}/${sha256Hex}`;
}

async function productIdFor(db: Kysely<Database>, productKey: string): Promise<string> {
  const product = await findProductByKey(db, productKey);
  if (!product) throw new AppError('NOT_FOUND', 'Product not found');
  if (product.status === 'retired') {
    throw new AppError('CONFLICT', 'Cannot add agreements to a retired product');
  }
  return product.product_id;
}

/**
 * Creates a draft version. The bytes go to object storage BEFORE the transaction (never hold a
 * transaction across storage I/O); a failed insert leaves only a content-addressed orphan.
 */
export async function createDraft(
  db: Kysely<Database>,
  storeOrNull: IObjectStore | undefined,
  actor: AdminPrincipal,
  productKey: string,
  input: CreateAgreementInput,
  ctx: CommandContext,
): Promise<IdempotentResult<AgreementDto>> {
  const store = requireStore(storeOrNull);
  const body = decodeAgreementBody(input);
  const sha256 = createHash('sha256').update(body).digest();
  const sha256Hex = sha256.toString('hex');
  const productId = await productIdFor(db, productKey);
  const objectKey = agreementObjectKey(productId, input.agreementKey, sha256Hex);
  const existing = await storage(() => store.head(objectKey));
  if (existing?.sha256Hex !== sha256Hex) {
    await storage(() =>
      store.put({ key: objectKey, body, contentType: input.contentType, sha256Hex }),
    );
  }
  return runIdempotent(
    db,
    {
      organizationId: null,
      scope: `admin:${actor.adminId}:agreement.create`,
      key: ctx.idempotencyKey,
      fingerprint: requestFingerprint({
        op: 'agreement.create',
        productKey,
        agreementKey: input.agreementKey,
        title: input.title,
        contentType: input.contentType,
        sha256Hex,
      }),
    },
    async (trx) => {
      await repo.lockAgreementKey(trx, productId, input.agreementKey);
      const version = await repo.nextVersion(trx, productId, input.agreementKey);
      const row = await repo.insertDraft(trx, {
        productId,
        agreementKey: input.agreementKey,
        version,
        title: input.title,
        contentType: input.contentType,
        objectKey,
        sha256,
        createdBy: actor.identityId,
      });
      await appendAudit(trx, {
        actorKind: 'platform_admin',
        actorIdentityId: actor.identityId,
        actionKey: 'agreement.draft_created',
        targetType: 'agreement',
        targetId: row.agreement_id,
        organizationId: null,
        productId,
        requestId: ctx.requestId,
        metadata: { agreementKey: row.agreement_key, version, sha256: sha256Hex },
      });
      return { status: 201, body: toAgreementDto(row) };
    },
  );
}

/**
 * Publishes a draft: the bytes are re-verified in storage first (outside the transaction), then the
 * current version of the key is retired and this one published atomically, with an outbox event that
 * re-opens the acceptance gate for every organization (plan B5).
 */
export async function publishAgreement(
  db: Kysely<Database>,
  storeOrNull: IObjectStore | undefined,
  actor: AdminPrincipal,
  params: { productKey: string; agreementId: string },
  ctx: CommandContext,
): Promise<IdempotentResult<AgreementDto>> {
  const store = requireStore(storeOrNull);
  const product = await findProductByKey(db, params.productKey);
  if (!product) throw new AppError('NOT_FOUND', 'Product not found');
  const draft = await repo.findAgreement(db, product.product_id, params.agreementId);
  if (!draft) throw new AppError('NOT_FOUND', 'Agreement not found');
  const head = await storage(() => store.head(draft.immutable_object_key));
  if (head?.sha256Hex !== draft.body_sha256.toString('hex')) {
    throw new AppError('CONFLICT', 'Agreement bytes are missing or do not match their hash');
  }
  return runIdempotent(
    db,
    {
      organizationId: null,
      scope: `admin:${actor.adminId}:agreement.publish`,
      key: ctx.idempotencyKey,
      fingerprint: requestFingerprint({ op: 'agreement.publish', params }),
    },
    async (trx) => {
      await repo.lockAgreementKey(trx, product.product_id, draft.agreement_key);
      const current = await repo.findAgreement(trx, product.product_id, draft.agreement_id, true);
      if (current?.status !== 'draft') {
        throw new AppError('INVALID_TRANSITION', 'Only a draft can be published', {
          details: { status: current?.status ?? null },
        });
      }
      const retired = await repo.retirePublished(trx, product.product_id, draft.agreement_key);
      const row = await repo.publish(trx, draft.agreement_id);
      await appendAudit(trx, {
        actorKind: 'platform_admin',
        actorIdentityId: actor.identityId,
        actionKey: 'agreement.published',
        targetType: 'agreement',
        targetId: row.agreement_id,
        organizationId: null,
        productId: product.product_id,
        requestId: ctx.requestId,
        metadata: { agreementKey: row.agreement_key, version: row.version, retired },
      });
      await appendOutbox(trx, {
        aggregateType: 'agreement',
        aggregateId: row.agreement_id,
        aggregateVersion: row.version,
        eventType: EVENT_TYPES.agreementPublished,
        payload: agreementPublishedV1.parse({
          productId: product.product_id,
          productKey: product.product_key,
          agreementId: row.agreement_id,
          agreementKey: row.agreement_key,
          agreementVersion: row.version,
          bodySha256: row.body_sha256.toString('hex'),
          publishedAt: (row.published_at ?? new Date()).toISOString(),
        }),
      });
      return { status: 200, body: toAgreementDto(row) };
    },
  );
}

export async function listAgreements(
  db: Kysely<Database>,
  productKey: string,
  query: { limit: number; cursor?: string | undefined },
): Promise<Page<AgreementDto>> {
  const product = await findProductByKey(db, productKey);
  if (!product) throw new AppError('NOT_FOUND', 'Product not found');
  const rows = await repo.listAgreements(
    db,
    product.product_id,
    query.limit,
    parseCursor(query.cursor),
  );
  return toPage(rows, query.limit, (r) => r.agreement_id, toAgreementDto);
}

/**
 * Reads the immutable bytes and re-verifies them against the hash recorded at creation; a mismatch
 * (storage corruption or tampering) is an error and no bytes are served.
 */
export async function readAgreementContent(
  storeOrNull: IObjectStore | undefined,
  row: repo.AgreementRow,
  log?: { error: (obj: object, msg: string) => void },
): Promise<AgreementContentDto> {
  const store = requireStore(storeOrNull);
  const body = await storage(() => store.get(row.immutable_object_key));
  const expected = row.body_sha256.toString('hex');
  if (!body || createHash('sha256').update(body).digest('hex') !== expected) {
    log?.error(
      { agreementId: row.agreement_id, alert: 'agreement_integrity' },
      'agreement bytes mismatch',
    );
    throw new AppError('INTERNAL', 'Agreement content failed its integrity check', {
      retryable: false,
    });
  }
  return {
    agreementId: row.agreement_id,
    contentType: row.content_type ?? 'application/pdf',
    bodySha256: expected,
    bodyBase64: body.toString('base64'),
  };
}

export async function agreementContentForOperator(
  db: Kysely<Database>,
  store: IObjectStore | undefined,
  params: { productKey: string; agreementId: string },
  log?: { error: (obj: object, msg: string) => void },
): Promise<AgreementContentDto> {
  const product = await findProductByKey(db, params.productKey);
  if (!product) throw new AppError('NOT_FOUND', 'Product not found');
  const row = await repo.findAgreement(db, product.product_id, params.agreementId);
  if (!row) throw new AppError('NOT_FOUND', 'Agreement not found');
  return readAgreementContent(store, row, log);
}
