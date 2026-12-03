import type { FastifyReply, FastifyRequest } from 'fastify';
import { sql, type Kysely, type Transaction } from 'kysely';
import pg from 'pg';
import { z } from 'zod';
import { AppError } from '@suntek/contracts';
import { constantTimeEqual, sha256 } from '@suntek/crypto-kit';
import { setTenantContext } from '@suntek/tenant-db';
import type { Database } from '@suntek/umbrella-db';

const KEY = /^[A-Za-z0-9_-]{16,128}$/;
const DEFAULT_TTL_HOURS = 24;

/** Documents the header in OpenAPI; presence and format are enforced by `idempotencyKeyFrom`. */
export const idempotencyHeaders = z.looseObject({
  'idempotency-key': z
    .string()
    .optional()
    .describe('Required on every mutation: 16–128 chars of [A-Za-z0-9_-], unique per intent.'),
});

export function idempotencyKeyFrom(req: FastifyRequest): string {
  const raw = req.headers['idempotency-key'];
  if (raw === undefined) {
    throw new AppError('IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required');
  }
  if (typeof raw !== 'string' || !KEY.test(raw)) {
    throw new AppError('VALIDATION_ERROR', 'Idempotency-Key header is malformed');
  }
  return raw;
}

/** Deterministic JSON (sorted keys) so equivalent requests hash identically. */
export function stableStringify(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

export function requestFingerprint(parts: unknown): Buffer {
  return sha256(stableStringify(parts));
}

export interface IdempotencyScope {
  /** Tenant the operation targets; null only for global (pre-tenant) operations. */
  organizationId: string | null;
  scope: string;
  key: string;
  fingerprint: Buffer;
  ttlHours?: number;
  /**
   * Tenant role (RLS-bound): sets the transaction-local tenant context to `organizationId` before
   * anything else runs in the transaction.
   */
  tenantContext?: boolean;
}

export interface IdempotentOutcome<T> {
  status: number;
  body: T;
  /** Body persisted for replays when the live body carries a one-time secret. */
  stored?: T;
}

export interface IdempotentResult<T> {
  status: number;
  body: T;
  replayed: boolean;
}

/**
 * Runs `fn` exactly once per (tenant, scope, key). The idempotency record, the business writes,
 * audit and outbox commit in ONE transaction, so a failure leaves nothing behind and the client may
 * retry. A concurrent duplicate blocks on the unique index until the first commits, then replays.
 * Same key with a different request → 409 IDEMPOTENCY_KEY_REUSED.
 */
export async function runIdempotent<T>(
  db: Kysely<Database>,
  scope: IdempotencyScope,
  fn: (trx: Transaction<Database>) => Promise<IdempotentOutcome<T>>,
): Promise<IdempotentResult<T>> {
  const ttl = scope.ttlHours ?? DEFAULT_TTL_HOURS;
  return db.transaction().execute(async (trx) => {
    if (scope.tenantContext) {
      if (scope.organizationId === null) throw new Error('tenantContext requires an organization');
      await setTenantContext(trx, scope.organizationId);
    }
    const base = trx.insertInto('umbrella.idempotency_records').values({
      organization_id: scope.organizationId,
      scope_key: scope.scope,
      idempotency_key: scope.key,
      request_sha256: scope.fingerprint,
      expires_at: sql<Date>`now() + make_interval(hours => ${ttl})`,
    });
    const inserted = await (
      scope.organizationId === null
        ? base.onConflict((oc) =>
            oc
              .columns(['scope_key', 'idempotency_key'])
              .where('organization_id', 'is', null)
              .doNothing(),
          )
        : base.onConflict((oc) =>
            oc
              .columns(['organization_id', 'scope_key', 'idempotency_key'])
              .where('organization_id', 'is not', null)
              .doNothing(),
          )
    )
      .returning('idempotency_id')
      .executeTakeFirst()
      .catch((err: unknown) => {
        // Tenant-scoped records reference the organization: an unknown tenant is a 404, not a 400.
        if (err instanceof pg.DatabaseError && err.code === '23503') {
          throw new AppError('NOT_FOUND', 'Organization not found');
        }
        throw err;
      });

    if (!inserted) {
      let existing = trx
        .selectFrom('umbrella.idempotency_records')
        .select(['request_sha256', 'response_status', 'response_body'])
        .where('scope_key', '=', scope.scope)
        .where('idempotency_key', '=', scope.key);
      existing =
        scope.organizationId === null
          ? existing.where('organization_id', 'is', null)
          : existing.where('organization_id', '=', scope.organizationId);
      const row = await existing.executeTakeFirstOrThrow();
      if (!constantTimeEqual(row.request_sha256, scope.fingerprint)) {
        throw new AppError(
          'IDEMPOTENCY_KEY_REUSED',
          'Idempotency-Key was already used with a different request',
        );
      }
      if (row.response_status === null) {
        throw new AppError('IDEMPOTENCY_IN_PROGRESS', 'The original request is still in progress');
      }
      return { status: row.response_status, body: row.response_body as T, replayed: true };
    }

    const outcome = await fn(trx);
    await trx
      .updateTable('umbrella.idempotency_records')
      .set({
        response_status: outcome.status,
        response_body: JSON.stringify(outcome.stored ?? outcome.body),
      })
      .where('idempotency_id', '=', inserted.idempotency_id)
      .execute();
    return { status: outcome.status, body: outcome.body, replayed: false };
  });
}

export function markReplay(reply: FastifyReply, result: { replayed: boolean }): void {
  if (result.replayed) void reply.header('idempotent-replayed', 'true');
}
