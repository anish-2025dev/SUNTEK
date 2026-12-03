import type { Kysely, Transaction } from 'kysely';
import {
  AppError,
  EVENT_TYPES,
  subscriptionLegalHoldChangedV1,
  subscriptionMaintenanceChangedV1,
  subscriptionStateChangedV1,
  type Page,
} from '@suntek/contracts';
import { isUuid } from '@suntek/tenant-db';
import type { Database } from '@suntek/umbrella-db';
import { appendAudit, appendOutbox, type AuditInput, type OutboxInput } from '@suntek/umbrella-db';
import type { AdminPrincipal } from '../../http/admin-auth.js';
import {
  requestFingerprint,
  runIdempotent,
  type IdempotentResult,
} from '../../http/idempotency.js';
import { parseCursor, toPage } from '../../http/pagination.js';
import * as repo from './repository.js';
import type {
  ChangeStateInput,
  LegalHoldInput,
  MaintenanceInput,
  NewSubscriptionInput,
  StateChangeResult,
  SubscriptionDto,
} from './schemas.js';
import { datesForState, decideTransition } from './state-machine.js';

export interface CommandContext {
  idempotencyKey: string;
  requestId: string;
}

const DAY_MS = 86_400_000;
const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function toSubscriptionDto(r: repo.SubscriptionRow, productKey: string): SubscriptionDto {
  return {
    subscriptionId: r.subscription_id,
    organizationId: r.organization_id,
    productId: r.product_id,
    productKey,
    planId: r.plan_id,
    state: r.state,
    stateReasonCode: r.state_reason_code,
    stateReasonCategory: r.state_reason_category,
    version: Number(r.version),
    legalHold: r.legal_hold,
    maintenanceMode: r.maintenance_mode,
    trialEndsAt: iso(r.trial_ends_at),
    graceUntil: iso(r.grace_until),
    readOnlyUntil: iso(r.read_only_until),
    deactivatedAt: iso(r.deactivated_at),
    retentionUntil: iso(r.retention_until),
    changedAt: r.changed_at.toISOString(),
  };
}

/**
 * Creates subscriptions inside the caller's transaction, with history, audit and outbox rows.
 * Shared by 1-form onboarding and "add product to organization".
 */
export async function createSubscriptionsInTx(
  trx: Transaction<Database>,
  actor: AdminPrincipal,
  organizationId: string,
  entries: readonly NewSubscriptionInput[],
  requestId: string,
): Promise<(repo.SubscriptionRow & { product_key: string; plan_key: string })[]> {
  if (entries.length === 0) return [];
  const catalog = await repo.resolveCatalog(trx, entries);
  const now = await repo.databaseNow(trx);
  const resolved = entries.map((e) => {
    const c = catalog.find((x) => x.product_key === e.productKey && x.plan_key === e.planKey);
    if (!c) {
      throw new AppError('VALIDATION_ERROR', 'Unknown product or plan', {
        details: { productKey: e.productKey, planKey: e.planKey },
      });
    }
    if (c.product_status !== 'active' && c.product_status !== 'maintenance') {
      throw new AppError('VALIDATION_ERROR', 'Product is not available for subscription', {
        details: { productKey: e.productKey, status: c.product_status },
      });
    }
    if (!c.plan_active) {
      throw new AppError('VALIDATION_ERROR', 'Plan is not active', {
        details: { productKey: e.productKey, planKey: e.planKey },
      });
    }
    return { entry: e, catalog: c };
  });

  const rows = await repo.insertSubscriptions(
    trx,
    resolved.map(({ entry, catalog: c }) => ({
      organization_id: organizationId,
      product_id: c.product_id,
      plan_id: c.plan_id,
      state: entry.startAs,
      state_reason_code: 'ONBOARDED',
      state_reason_category: 'commercial',
      trial_ends_at:
        entry.startAs === 'trial' ? new Date(now.getTime() + c.trial_days * DAY_MS) : null,
      changed_by: actor.identityId,
    })),
  );
  const withKeys = rows.map((r) => {
    const c = resolved.find((x) => x.catalog.product_id === r.product_id);
    if (!c) throw new Error('inserted subscription without catalog entry');
    return { ...r, product_key: c.catalog.product_key, plan_key: c.catalog.plan_key };
  });

  await repo.insertHistory(
    trx,
    withKeys.map((r) => ({
      organization_id: r.organization_id,
      product_id: r.product_id,
      subscription_id: r.subscription_id,
      from_state: null,
      to_state: r.state,
      from_version: null,
      to_version: r.version,
      actor_kind: 'platform_admin',
      actor_identity_id: actor.identityId,
      reason_code: 'ONBOARDED',
      reason_category: 'commercial',
      request_id: requestId,
    })),
  );
  await appendAudit(
    trx,
    withKeys.map((r): AuditInput => ({
      actorKind: 'platform_admin',
      actorIdentityId: actor.identityId,
      actionKey: 'subscription.created',
      targetType: 'subscription',
      targetId: r.subscription_id,
      organizationId: r.organization_id,
      productId: r.product_id,
      requestId,
      reasonCode: 'ONBOARDED',
      metadata: { state: r.state, planKey: r.plan_key },
    })),
  );
  await appendOutbox(
    trx,
    withKeys.map((r): OutboxInput => ({
      aggregateType: 'subscription',
      aggregateId: r.subscription_id,
      aggregateVersion: r.version,
      eventType: EVENT_TYPES.subscriptionStateChanged,
      payload: subscriptionStateChangedV1.parse({
        organizationId: r.organization_id,
        productId: r.product_id,
        productKey: r.product_key,
        subscriptionId: r.subscription_id,
        fromState: null,
        toState: r.state,
        reasonCategory: r.state_reason_category,
        version: Number(r.version),
        changedAt: r.changed_at.toISOString(),
      }),
    })),
  );
  return withKeys;
}

export async function addSubscription(
  db: Kysely<Database>,
  actor: AdminPrincipal,
  organizationId: string,
  input: NewSubscriptionInput,
  ctx: CommandContext,
): Promise<IdempotentResult<SubscriptionDto>> {
  return runIdempotent(
    db,
    {
      organizationId,
      scope: `admin:${actor.adminId}:subscription.create`,
      key: ctx.idempotencyKey,
      fingerprint: requestFingerprint({ op: 'subscription.create', organizationId, input }),
    },
    async (trx) => {
      const org = await repo.findOrganizationForShare(trx, organizationId);
      if (!org) throw new AppError('NOT_FOUND', 'Organization not found');
      if (org.status === 'closed') throw new AppError('CONFLICT', 'Organization is closed');
      const [row] = await createSubscriptionsInTx(
        trx,
        actor,
        organizationId,
        [input],
        ctx.requestId,
      );
      if (!row) throw new Error('subscription insert returned nothing');
      return { status: 201, body: toSubscriptionDto(row, row.product_key) };
    },
  );
}

/**
 * The single toggle (V4 §5): one transaction locks the subscription, checks `expectedVersion`,
 * applies the state-machine rules and writes subscription + history + audit + outbox atomically.
 * Entitlement propagation happens after commit via the outbox relay (Sprint 3).
 */
export async function changeSubscriptionState(
  db: Kysely<Database>,
  actor: AdminPrincipal,
  params: { orgId: string; productKey: string },
  input: ChangeStateInput,
  ctx: CommandContext,
): Promise<IdempotentResult<StateChangeResult>> {
  return runIdempotent(
    db,
    {
      organizationId: params.orgId,
      scope: `admin:${actor.adminId}:subscription.state`,
      key: ctx.idempotencyKey,
      fingerprint: requestFingerprint({ op: 'subscription.state', params, input }),
    },
    async (trx) => {
      const sub = await repo.lockSubscription(trx, params.orgId, params.productKey);
      if (!sub)
        throw new AppError('NOT_FOUND', 'Subscription not found', {
          productKey: params.productKey,
        });
      if (Number(sub.version) !== input.expectedVersion) {
        throw new AppError('VERSION_CONFLICT', 'Subscription was changed by someone else', {
          productKey: params.productKey,
          details: { currentVersion: Number(sub.version), currentState: sub.state },
        });
      }
      const decision = decideTransition({
        from: sub.state,
        to: input.targetState,
        actorKind: 'platform_admin',
        adminRole: actor.role,
        currentCategory: sub.state_reason_category,
        reasonCategory: input.reasonCategory,
        legalHold: sub.legal_hold,
      });
      if (!decision.ok) {
        throw new AppError(decision.code, 'Subscription state change is not allowed', {
          productKey: params.productKey,
          details: { from: sub.state, to: input.targetState, reason: decision.reason },
        });
      }
      const dates = datesForState(
        input.targetState,
        {
          graceDays: sub.grace_days,
          readOnlyDays: sub.read_only_days,
          retentionDays: sub.default_retention_days,
        },
        sub.db_now,
        {
          grace_until: sub.grace_until,
          read_only_until: sub.read_only_until,
          deactivated_at: sub.deactivated_at,
          retention_until: sub.retention_until,
        },
      );
      const updated = await repo.updateSubscription(trx, sub.subscription_id, sub.version, {
        state: input.targetState,
        state_reason_code: input.reasonCode,
        state_reason_category: input.reasonCategory,
        changed_by: actor.identityId,
        ...dates,
      });
      if (!updated)
        throw new AppError('VERSION_CONFLICT', 'Subscription was changed by someone else');

      await repo.insertHistory(trx, [
        {
          organization_id: updated.organization_id,
          product_id: updated.product_id,
          subscription_id: updated.subscription_id,
          from_state: sub.state,
          to_state: updated.state,
          from_version: sub.version,
          to_version: updated.version,
          actor_kind: 'platform_admin',
          actor_identity_id: actor.identityId,
          reason_code: input.reasonCode,
          reason_category: input.reasonCategory,
          reason_text: input.reasonText ?? null,
          request_id: ctx.requestId,
        },
      ]);
      await appendAudit(trx, {
        actorKind: 'platform_admin',
        actorIdentityId: actor.identityId,
        actionKey: 'subscription.state_changed',
        targetType: 'subscription',
        targetId: updated.subscription_id,
        organizationId: updated.organization_id,
        productId: updated.product_id,
        requestId: ctx.requestId,
        reasonCode: input.reasonCode,
        metadata: {
          from: sub.state,
          to: updated.state,
          version: Number(updated.version),
          category: input.reasonCategory,
        },
      });
      await appendOutbox(trx, {
        aggregateType: 'subscription',
        aggregateId: updated.subscription_id,
        aggregateVersion: updated.version,
        eventType: EVENT_TYPES.subscriptionStateChanged,
        payload: subscriptionStateChangedV1.parse({
          organizationId: updated.organization_id,
          productId: updated.product_id,
          productKey: params.productKey,
          subscriptionId: updated.subscription_id,
          fromState: sub.state,
          toState: updated.state,
          reasonCategory: input.reasonCategory,
          version: Number(updated.version),
          changedAt: updated.changed_at.toISOString(),
        }),
      });
      return {
        status: 200,
        body: {
          organizationId: updated.organization_id,
          productKey: params.productKey,
          subscriptionId: updated.subscription_id,
          previousState: sub.state,
          state: updated.state,
          version: Number(updated.version),
          propagation: 'pending' as const,
        },
      };
    },
  );
}

/** Legal hold blocks purge unconditionally (V4 §5). Super-admin only; versioned like a toggle. */
export async function setLegalHold(
  db: Kysely<Database>,
  actor: AdminPrincipal,
  params: { orgId: string; productKey: string },
  input: LegalHoldInput,
  ctx: CommandContext,
): Promise<IdempotentResult<SubscriptionDto>> {
  return runIdempotent(
    db,
    {
      organizationId: params.orgId,
      scope: `admin:${actor.adminId}:subscription.legal_hold`,
      key: ctx.idempotencyKey,
      fingerprint: requestFingerprint({ op: 'subscription.legal_hold', params, input }),
    },
    async (trx) => {
      const sub = await repo.lockSubscription(trx, params.orgId, params.productKey);
      if (!sub) throw new AppError('NOT_FOUND', 'Subscription not found');
      if (Number(sub.version) !== input.expectedVersion) {
        throw new AppError('VERSION_CONFLICT', 'Subscription was changed by someone else', {
          details: { currentVersion: Number(sub.version) },
        });
      }
      if (sub.legal_hold === input.enabled) {
        throw new AppError(
          'CONFLICT',
          input.enabled ? 'Legal hold is already active' : 'Legal hold is not active',
        );
      }
      if (sub.state === 'archived_deleted') {
        throw new AppError('INVALID_TRANSITION', 'Subscription data has already been purged');
      }
      const updated = await repo.updateSubscription(trx, sub.subscription_id, sub.version, {
        legal_hold: input.enabled,
        legal_hold_reason: input.enabled ? input.reason : null,
      });
      if (!updated)
        throw new AppError('VERSION_CONFLICT', 'Subscription was changed by someone else');
      await repo.insertLegalHoldEvent(trx, {
        subscription_id: updated.subscription_id,
        enabled: input.enabled,
        reason: input.reason,
        actor_identity_id: actor.identityId,
      });
      await appendAudit(trx, {
        actorKind: 'platform_admin',
        actorIdentityId: actor.identityId,
        actionKey: input.enabled
          ? 'subscription.legal_hold_enabled'
          : 'subscription.legal_hold_released',
        targetType: 'subscription',
        targetId: updated.subscription_id,
        organizationId: updated.organization_id,
        productId: updated.product_id,
        requestId: ctx.requestId,
        metadata: { version: Number(updated.version) },
      });
      await appendOutbox(trx, {
        aggregateType: 'subscription',
        aggregateId: updated.subscription_id,
        aggregateVersion: updated.version,
        eventType: EVENT_TYPES.subscriptionLegalHoldChanged,
        payload: subscriptionLegalHoldChangedV1.parse({
          organizationId: updated.organization_id,
          productId: updated.product_id,
          productKey: params.productKey,
          subscriptionId: updated.subscription_id,
          legalHold: updated.legal_hold,
          version: Number(updated.version),
          changedAt: updated.changed_at.toISOString(),
        }),
      });
      return { status: 200, body: toSubscriptionDto(updated, params.productKey) };
    },
  );
}

/** Starts or ends a per-organization maintenance window (version-checked, audited, published). */
export async function setMaintenance(
  db: Kysely<Database>,
  actor: AdminPrincipal,
  params: { orgId: string; productKey: string },
  input: MaintenanceInput,
  ctx: CommandContext,
): Promise<IdempotentResult<SubscriptionDto>> {
  if (!isUuid(params.orgId)) throw new AppError('NOT_FOUND', 'Subscription not found');
  return runIdempotent(
    db,
    {
      organizationId: params.orgId,
      scope: `admin:${actor.adminId}:subscription.maintenance`,
      key: ctx.idempotencyKey,
      fingerprint: requestFingerprint({ op: 'subscription.maintenance', params, input }),
    },
    async (trx) => {
      const sub = await repo.lockSubscription(trx, params.orgId, params.productKey);
      if (!sub) throw new AppError('NOT_FOUND', 'Subscription not found');
      if (Number(sub.version) !== input.expectedVersion) {
        throw new AppError('VERSION_CONFLICT', 'Subscription was changed by someone else', {
          details: { currentVersion: Number(sub.version), maintenanceMode: sub.maintenance_mode },
        });
      }
      if (sub.maintenance_mode === input.enabled) {
        throw new AppError(
          'CONFLICT',
          input.enabled ? 'Maintenance is already on' : 'Maintenance is not on',
        );
      }
      if (sub.state === 'archived_deleted' || sub.state === 'deactivated') {
        throw new AppError('INVALID_TRANSITION', 'Subscription is no longer in service');
      }
      const updated = await repo.updateSubscription(trx, sub.subscription_id, sub.version, {
        maintenance_mode: input.enabled,
        changed_by: actor.identityId,
      });
      if (!updated)
        throw new AppError('VERSION_CONFLICT', 'Subscription was changed by someone else');
      await appendAudit(trx, {
        actorKind: 'platform_admin',
        actorIdentityId: actor.identityId,
        actionKey: input.enabled
          ? 'subscription.maintenance_started'
          : 'subscription.maintenance_ended',
        targetType: 'subscription',
        targetId: updated.subscription_id,
        organizationId: updated.organization_id,
        productId: updated.product_id,
        requestId: ctx.requestId,
        reasonCode: input.reasonCode,
        metadata: { version: Number(updated.version) },
      });
      await appendOutbox(trx, {
        aggregateType: 'subscription',
        aggregateId: updated.subscription_id,
        aggregateVersion: updated.version,
        eventType: EVENT_TYPES.subscriptionMaintenanceChanged,
        payload: subscriptionMaintenanceChangedV1.parse({
          organizationId: updated.organization_id,
          productId: updated.product_id,
          productKey: params.productKey,
          subscriptionId: updated.subscription_id,
          maintenance: updated.maintenance_mode,
          version: Number(updated.version),
          changedAt: updated.changed_at.toISOString(),
        }),
      });
      return { status: 200, body: toSubscriptionDto(updated, params.productKey) };
    },
  );
}

export async function listSubscriptionHistory(
  db: Kysely<Database>,
  params: { orgId: string; productKey: string },
  query: { limit: number; cursor?: string | undefined },
): Promise<Page<ReturnType<typeof toHistoryDto>>> {
  if (!isUuid(params.orgId)) throw new AppError('NOT_FOUND', 'Subscription not found');
  const productId = await repo.findProductIdForOrg(db, params.orgId, params.productKey);
  if (!productId) throw new AppError('NOT_FOUND', 'Subscription not found');
  const rows = await repo.listHistory(
    db,
    params.orgId,
    productId,
    query.limit,
    parseCursor(query.cursor),
  );
  return toPage(rows, query.limit, (r) => r.history_id, toHistoryDto);
}

function toHistoryDto(r: repo.HistoryRow) {
  return {
    historyId: r.history_id,
    fromState: r.from_state,
    toState: r.to_state,
    fromVersion: r.from_version === null ? null : Number(r.from_version),
    toVersion: Number(r.to_version),
    actorKind: r.actor_kind,
    actorIdentityId: r.actor_identity_id,
    reasonCode: r.reason_code,
    reasonCategory: r.reason_category,
    reasonText: r.reason_text,
    requestId: r.request_id,
    createdAt: r.created_at.toISOString(),
  };
}
