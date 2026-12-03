import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { AppError, type Page } from '@suntek/contracts';
import { encryptField, randomToken, type ISecretProvider } from '@suntek/crypto-kit';
import { isForbiddenWebhookHost } from '@suntek/http-kit';
import { appendAudit, type Database } from '@suntek/umbrella-db';
import type { AdminPrincipal } from '../../http/admin-auth.js';
import {
  requestFingerprint,
  runIdempotent,
  type IdempotentOutcome,
  type IdempotentResult,
} from '../../http/idempotency.js';
import { parseCursor, toPage } from '../../http/pagination.js';
import * as repo from './repository.js';
import type {
  CreateWebhookInput,
  DeliveryDto,
  EndpointDto,
  EndpointWithSecret,
} from './schemas.js';

export interface CommandContext {
  idempotencyKey: string;
  requestId: string;
}

/** Previous secret stays valid this long after a rotation (plan W1). */
export const PREVIOUS_SECRET_OVERLAP_HOURS = 24;

/** AAD binds a ciphertext to its endpoint; current and previous secrets share it (same endpoint). */
export const secretAad = (endpointId: string) => `umbrella.webhook_endpoints.secret:${endpointId}`;

const audit = (actor: AdminPrincipal) =>
  ({ actorKind: 'platform_admin', actorIdentityId: actor.identityId }) as const;

function toEndpointDto(r: Omit<repo.EndpointRow, 'secret_ciphertext'>): EndpointDto {
  return {
    endpointId: r.endpoint_id,
    productKey: r.product_key,
    organizationId: r.organization_id,
    url: r.url,
    eventTypes: r.event_types,
    status: r.status,
    version: r.version,
    previousSecretExpiresAt: r.previous_secret_expires_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

function toDeliveryDto(r: repo.DeliveryRow): DeliveryDto {
  return {
    deliveryId: r.delivery_id,
    endpointId: r.endpoint_id,
    eventId: r.event_id,
    eventType: r.event_type,
    status: r.status,
    attempts: r.attempts,
    nextAttemptAt: r.next_attempt_at.toISOString(),
    lastStatusCode: r.last_status_code,
    lastErrorCode: r.last_error_code,
    deliveredAt: r.delivered_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
  };
}

function requireSecrets(secrets: ISecretProvider | undefined): ISecretProvider {
  if (!secrets) throw new AppError('DEPENDENCY_UNAVAILABLE', 'Field encryption is not configured');
  return secrets;
}

function newSecret(): string {
  return `whsec_${randomToken(32)}`;
}

/**
 * Registers an endpoint. The secret is generated and encrypted **before** the transaction (key
 * providers may be remote); it is returned once and never stored in the idempotency record.
 */
export async function createEndpoint(
  db: Kysely<Database>,
  secrets: ISecretProvider | undefined,
  actor: AdminPrincipal,
  input: CreateWebhookInput,
  ctx: CommandContext,
  allowPrivateTargets = false,
): Promise<IdempotentResult<EndpointWithSecret>> {
  const provider = requireSecrets(secrets);
  if (!allowPrivateTargets && isForbiddenWebhookHost(new URL(input.url).hostname)) {
    throw new AppError('VALIDATION_ERROR', 'Webhook URL must point to a public host');
  }
  const endpointId = randomUUID();
  const secret = newSecret();
  const ciphertext = await encryptField(provider, secret, secretAad(endpointId));
  return runIdempotent(
    db,
    {
      organizationId: null,
      scope: `admin:${actor.adminId}:webhook.create`,
      key: ctx.idempotencyKey,
      fingerprint: requestFingerprint({ op: 'webhook.create', input }),
    },
    async (trx): Promise<IdempotentOutcome<EndpointWithSecret>> => {
      const productId = await repo.productIdByKey(trx, input.productKey);
      if (!productId) throw new AppError('NOT_FOUND', 'Product not found');
      await trx
        .insertInto('umbrella.webhook_endpoints')
        .values({
          endpoint_id: endpointId,
          product_id: productId,
          organization_id: input.organizationId,
          url: input.url,
          event_types: input.eventTypes,
          secret_ciphertext: ciphertext,
          created_by: actor.identityId,
        })
        .execute()
        .catch((err: unknown) => {
          if ((err as { code?: string }).code === '23503') {
            throw new AppError('NOT_FOUND', 'Organization not found');
          }
          throw err;
        });
      await appendAudit(trx, {
        ...audit(actor),
        actionKey: 'webhook.endpoint_created',
        targetType: 'webhook_endpoint',
        targetId: endpointId,
        organizationId: input.organizationId,
        productId,
        requestId: ctx.requestId,
        metadata: { eventTypes: input.eventTypes },
      });
      const row = await repo.findEndpoint(trx, endpointId);
      if (!row) throw new AppError('INTERNAL', 'Endpoint vanished');
      const endpoint = toEndpointDto(row);
      return { status: 201, body: { endpoint, secret }, stored: { endpoint, secret: null } };
    },
  );
}

/** Rotates the signing secret; the previous one keeps verifying for 24 h. `expectedVersion` → 409. */
export async function rotateSecret(
  db: Kysely<Database>,
  secrets: ISecretProvider | undefined,
  actor: AdminPrincipal,
  endpointId: string,
  expectedVersion: number,
  ctx: CommandContext,
): Promise<IdempotentResult<EndpointWithSecret>> {
  const provider = requireSecrets(secrets);
  const secret = newSecret();
  const ciphertext = await encryptField(provider, secret, secretAad(endpointId));
  return runIdempotent(
    db,
    {
      organizationId: null,
      scope: `admin:${actor.adminId}:webhook.rotate`,
      key: ctx.idempotencyKey,
      fingerprint: requestFingerprint({ op: 'webhook.rotate', endpointId, expectedVersion }),
    },
    async (trx): Promise<IdempotentOutcome<EndpointWithSecret>> => {
      const current = await repo.findEndpoint(trx, endpointId, true);
      if (!current) throw new AppError('NOT_FOUND', 'Webhook endpoint not found');
      if (current.version !== expectedVersion) {
        throw new AppError('VERSION_CONFLICT', 'Endpoint was changed concurrently', {
          details: { currentVersion: current.version },
        });
      }
      await trx
        .updateTable('umbrella.webhook_endpoints')
        .set({
          previous_secret_ciphertext: current.secret_ciphertext,
          previous_secret_expires_at: sql<Date>`now() + make_interval(hours => ${PREVIOUS_SECRET_OVERLAP_HOURS})`,
          secret_ciphertext: ciphertext,
          version: sql<number>`version + 1`,
          updated_at: sql<Date>`now()`,
        })
        .where('endpoint_id', '=', endpointId)
        .execute();
      await appendAudit(trx, {
        ...audit(actor),
        actionKey: 'webhook.secret_rotated',
        targetType: 'webhook_endpoint',
        targetId: endpointId,
        organizationId: current.organization_id,
        productId: null,
        requestId: ctx.requestId,
      });
      const row = await repo.findEndpoint(trx, endpointId);
      if (!row) throw new AppError('INTERNAL', 'Endpoint vanished');
      const endpoint = toEndpointDto(row);
      return { status: 200, body: { endpoint, secret }, stored: { endpoint, secret: null } };
    },
  );
}

export async function setStatus(
  db: Kysely<Database>,
  actor: AdminPrincipal,
  endpointId: string,
  input: { status: 'active' | 'disabled'; expectedVersion: number },
  ctx: CommandContext,
): Promise<IdempotentResult<EndpointDto>> {
  return runIdempotent(
    db,
    {
      organizationId: null,
      scope: `admin:${actor.adminId}:webhook.status`,
      key: ctx.idempotencyKey,
      fingerprint: requestFingerprint({ op: 'webhook.status', endpointId, input }),
    },
    async (trx) => {
      const current = await repo.findEndpoint(trx, endpointId, true);
      if (!current) throw new AppError('NOT_FOUND', 'Webhook endpoint not found');
      if (current.version !== input.expectedVersion) {
        throw new AppError('VERSION_CONFLICT', 'Endpoint was changed concurrently', {
          details: { currentVersion: current.version },
        });
      }
      await trx
        .updateTable('umbrella.webhook_endpoints')
        .set({
          status: input.status,
          version: sql<number>`version + 1`,
          updated_at: sql<Date>`now()`,
        })
        .where('endpoint_id', '=', endpointId)
        .execute();
      await appendAudit(trx, {
        ...audit(actor),
        actionKey: `webhook.endpoint_${input.status === 'active' ? 'enabled' : 'disabled'}`,
        targetType: 'webhook_endpoint',
        targetId: endpointId,
        organizationId: current.organization_id,
        productId: null,
        requestId: ctx.requestId,
      });
      const row = await repo.findEndpoint(trx, endpointId);
      if (!row) throw new AppError('INTERNAL', 'Endpoint vanished');
      return { status: 200, body: toEndpointDto(row) };
    },
  );
}

export async function listEndpoints(
  db: Kysely<Database>,
  productKey: string,
  limit: number,
  rawCursor: string | undefined,
): Promise<Page<EndpointDto>> {
  const productId = await repo.productIdByKey(db, productKey);
  if (!productId) throw new AppError('NOT_FOUND', 'Product not found');
  const rows = await repo.listEndpoints(db, productId, limit, parseCursor(rawCursor));
  return toPage(
    rows,
    limit,
    (r) => r.endpoint_id,
    (r) => toEndpointDto(r),
  );
}

export async function listDeliveries(
  db: Kysely<Database>,
  endpointId: string,
  limit: number,
  rawCursor: string | undefined,
): Promise<Page<DeliveryDto>> {
  if (!(await repo.findEndpoint(db, endpointId))) {
    throw new AppError('NOT_FOUND', 'Webhook endpoint not found');
  }
  const rows = await repo.listDeliveries(db, endpointId, limit, parseCursor(rawCursor));
  return toPage(rows, limit, (r) => r.delivery_id, toDeliveryDto);
}

/** Operator redelivery of a dead delivery. Concurrent requests: one succeeds, the rest get 409. */
export async function redeliver(
  db: Kysely<Database>,
  actor: AdminPrincipal,
  deliveryId: string,
  ctx: CommandContext,
): Promise<IdempotentResult<{ deliveryId: string; status: 'pending' }>> {
  return runIdempotent(
    db,
    {
      organizationId: null,
      scope: `admin:${actor.adminId}:webhook.redeliver`,
      key: ctx.idempotencyKey,
      fingerprint: requestFingerprint({ op: 'webhook.redeliver', deliveryId }),
    },
    async (trx) => {
      const r = await repo.redeliver(trx, deliveryId);
      if (!r) {
        const exists = await trx
          .selectFrom('umbrella.webhook_deliveries')
          .select('status')
          .where('delivery_id', '=', deliveryId)
          .executeTakeFirst();
        if (!exists) throw new AppError('NOT_FOUND', 'Delivery not found');
        throw new AppError('INVALID_TRANSITION', 'Only dead deliveries can be redelivered', {
          details: { status: exists.status },
        });
      }
      await appendAudit(trx, {
        ...audit(actor),
        actionKey: 'webhook.delivery_redelivered',
        targetType: 'webhook_delivery',
        targetId: deliveryId,
        organizationId: null,
        productId: null,
        requestId: ctx.requestId,
      });
      return { status: 200, body: { deliveryId, status: 'pending' as const } };
    },
  );
}
