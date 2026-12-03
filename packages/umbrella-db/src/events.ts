import type { Transaction } from 'kysely';
import type { ActorKind } from '@suntek/contracts';
import type { Database } from './schema.js';

function isList<T>(value: T | readonly T[]): value is readonly T[] {
  return Array.isArray(value);
}
function toList<T>(value: T | readonly T[]): readonly T[] {
  return isList(value) ? value : [value];
}

export interface AuditInput {
  actorKind: ActorKind;
  actorIdentityId: string | null;
  actionKey: string;
  targetType: string;
  targetId: string | null;
  organizationId: string | null;
  productId: string | null;
  requestId: string;
  reasonCode?: string | null;
  /** Identifiers and codes only; never PII or secrets. */
  metadata?: Record<string, unknown>;
}

export async function appendAudit(
  trx: Transaction<Database>,
  events: AuditInput | readonly AuditInput[],
): Promise<void> {
  const list = toList(events);
  if (list.length === 0) return;
  await trx
    .insertInto('umbrella.audit_events')
    .values(
      list.map((e) => ({
        actor_kind: e.actorKind,
        actor_identity_id: e.actorIdentityId,
        action_key: e.actionKey,
        target_type: e.targetType,
        target_id: e.targetId,
        organization_id: e.organizationId,
        product_id: e.productId,
        request_id: e.requestId,
        reason_code: e.reasonCode ?? null,
        metadata: JSON.stringify(e.metadata ?? {}),
      })),
    )
    .execute();
}

export interface OutboxInput {
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: string | number;
  eventType: string;
  /** Must already be validated against its contract schema in @suntek/contracts. */
  payload: Record<string, unknown>;
}

/** Transactional outbox (V4 §10): published by the relay after commit, never inside the transaction. */
export async function appendOutbox(
  trx: Transaction<Database>,
  events: OutboxInput | readonly OutboxInput[],
): Promise<void> {
  const list = toList(events);
  if (list.length === 0) return;
  await trx
    .insertInto('umbrella.outbox_events')
    .values(
      list.map((e) => ({
        aggregate_type: e.aggregateType,
        aggregate_id: e.aggregateId,
        aggregate_version: e.aggregateVersion,
        event_type: e.eventType,
        payload: JSON.stringify(e.payload),
      })),
    )
    .execute();
}
