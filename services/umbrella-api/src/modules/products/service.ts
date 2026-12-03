import type { Kysely } from 'kysely';
import {
  AppError,
  EVENT_TYPES,
  productRegisteredV1,
  productStatusChangedV1,
  type Page,
  type ProductStatus,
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
import * as repo from './repository.js';
import type {
  ChangeProductStatusInput,
  CreateMetricInput,
  CreatePlanInput,
  CreateProductInput,
  MetricDto,
  PlanDto,
  ProductDto,
} from './schemas.js';

export interface CommandContext {
  idempotencyKey: string;
  requestId: string;
}

/** Product lifecycle: `retired` is terminal; maintenance is reversible. */
const PRODUCT_TRANSITIONS: Readonly<Record<ProductStatus, readonly ProductStatus[]>> = {
  draft: ['active', 'retired'],
  active: ['maintenance', 'retired'],
  maintenance: ['active', 'retired'],
  retired: [],
};

export function canChangeProductStatus(from: ProductStatus, to: ProductStatus): boolean {
  return PRODUCT_TRANSITIONS[from].includes(to);
}

export function toProductDto(r: repo.ProductRow): ProductDto {
  return {
    productId: r.product_id,
    productKey: r.product_key,
    displayName: r.display_name,
    integrationMode: r.integration_mode,
    status: r.status,
    version: Number(r.version),
    protocolVersion: r.protocol_version,
    manifestUrl: r.manifest_url,
    healthUrl: r.health_url,
    provisionUrl: r.provision_url,
    exportUrl: r.export_url,
    lifecycleUrl: r.lifecycle_url,
    defaultRetentionDays: r.default_retention_days,
    offlineLeaseMaxSeconds: r.offline_lease_max_seconds,
    activeManifestId: r.active_manifest_id,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

function toPlanDto(r: repo.PlanRow): PlanDto {
  return {
    planId: r.plan_id,
    productId: r.product_id,
    planKey: r.plan_key,
    displayName: r.display_name,
    currency: r.currency,
    priceMinor: r.price_minor,
    billingInterval: r.billing_interval,
    trialDays: r.trial_days,
    graceDays: r.grace_days,
    readOnlyDays: r.read_only_days,
    modules: r.modules,
    quotas: r.quotas_json,
    isActive: r.is_active,
    createdAt: r.created_at.toISOString(),
  };
}

function toMetricDto(r: repo.MetricRow): MetricDto {
  return {
    productId: r.product_id,
    metricKey: r.metric_key,
    description: r.description,
    unit: r.unit,
    maxDaily: r.max_daily,
    enabled: r.enabled,
  };
}

const actorAudit = (actor: AdminPrincipal) =>
  ({ actorKind: 'platform_admin', actorIdentityId: actor.identityId }) as const;

/** Registers a product without any core code change (V4 §3): catalog row + audit + outbox. */
export async function registerProduct(
  db: Kysely<Database>,
  actor: AdminPrincipal,
  input: CreateProductInput,
  ctx: CommandContext,
): Promise<IdempotentResult<ProductDto>> {
  return runIdempotent(
    db,
    {
      organizationId: null,
      scope: `admin:${actor.adminId}:product.register`,
      key: ctx.idempotencyKey,
      fingerprint: requestFingerprint({ op: 'product.register', input }),
    },
    async (trx) => {
      const row = await repo.insertProduct(trx, {
        product_key: input.productKey,
        display_name: input.displayName,
        integration_mode: input.integrationMode,
        manifest_url: input.manifestUrl ?? null,
        health_url: input.healthUrl ?? null,
        provision_url: input.provisionUrl ?? null,
        export_url: input.exportUrl ?? null,
        lifecycle_url: input.lifecycleUrl ?? null,
        default_retention_days: input.defaultRetentionDays,
        offline_lease_max_seconds: input.offlineLeaseMaxSeconds,
      });
      await appendAudit(trx, {
        ...actorAudit(actor),
        actionKey: 'product.registered',
        targetType: 'product',
        targetId: row.product_id,
        organizationId: null,
        productId: row.product_id,
        requestId: ctx.requestId,
      });
      await appendOutbox(trx, {
        aggregateType: 'product',
        aggregateId: row.product_id,
        aggregateVersion: row.version,
        eventType: EVENT_TYPES.productRegistered,
        payload: productRegisteredV1.parse({
          productId: row.product_id,
          productKey: row.product_key,
          integrationMode: row.integration_mode,
          status: row.status,
          registeredAt: row.created_at.toISOString(),
        }),
      });
      return { status: 201, body: toProductDto(row) };
    },
  );
}

export async function listProducts(
  db: Kysely<Database>,
  query: { limit: number; cursor?: string | undefined },
): Promise<Page<ProductDto>> {
  const rows = await repo.listProducts(db, query.limit, parseCursor(query.cursor));
  return toPage(rows, query.limit, (r) => r.product_id, toProductDto);
}

export async function getProduct(
  db: Kysely<Database>,
  productKey: string,
): Promise<repo.ProductRow> {
  const row = await repo.findProductByKey(db, productKey);
  if (!row) throw new AppError('NOT_FOUND', 'Product not found');
  return row;
}

/** Activation, maintenance window and retirement with optimistic concurrency. */
export async function changeProductStatus(
  db: Kysely<Database>,
  actor: AdminPrincipal,
  productKey: string,
  input: ChangeProductStatusInput,
  ctx: CommandContext,
): Promise<IdempotentResult<ProductDto>> {
  return runIdempotent(
    db,
    {
      organizationId: null,
      scope: `admin:${actor.adminId}:product.status`,
      key: ctx.idempotencyKey,
      fingerprint: requestFingerprint({ op: 'product.status', productKey, input }),
    },
    async (trx) => {
      const current = await repo.findProductByKey(trx, productKey, true);
      if (!current) throw new AppError('NOT_FOUND', 'Product not found');
      if (Number(current.version) !== input.expectedVersion) {
        throw new AppError('VERSION_CONFLICT', 'Product was changed by someone else', {
          details: { currentVersion: Number(current.version), currentStatus: current.status },
        });
      }
      if (!canChangeProductStatus(current.status, input.status)) {
        throw new AppError('INVALID_TRANSITION', 'Product status change is not allowed', {
          details: { from: current.status, to: input.status },
        });
      }
      const row = await repo.updateProductStatus(
        trx,
        current.product_id,
        current.version,
        input.status,
      );
      if (!row) throw new AppError('VERSION_CONFLICT', 'Product was changed by someone else');
      await appendAudit(trx, {
        ...actorAudit(actor),
        actionKey: 'product.status_changed',
        targetType: 'product',
        targetId: row.product_id,
        organizationId: null,
        productId: row.product_id,
        requestId: ctx.requestId,
        reasonCode: input.reasonCode,
        metadata: { from: current.status, to: row.status, version: Number(row.version) },
      });
      await appendOutbox(trx, {
        aggregateType: 'product',
        aggregateId: row.product_id,
        aggregateVersion: row.version,
        eventType: EVENT_TYPES.productStatusChanged,
        payload: productStatusChangedV1.parse({
          productId: row.product_id,
          productKey: row.product_key,
          fromStatus: current.status,
          toStatus: row.status,
          version: Number(row.version),
          changedAt: row.updated_at.toISOString(),
        }),
      });
      return { status: 200, body: toProductDto(row) };
    },
  );
}

export async function createPlan(
  db: Kysely<Database>,
  actor: AdminPrincipal,
  productKey: string,
  input: CreatePlanInput,
  ctx: CommandContext,
): Promise<IdempotentResult<PlanDto>> {
  return runIdempotent(
    db,
    {
      organizationId: null,
      scope: `admin:${actor.adminId}:plan.create`,
      key: ctx.idempotencyKey,
      fingerprint: requestFingerprint({ op: 'plan.create', productKey, input }),
    },
    async (trx) => {
      const product = await repo.findProductByKey(trx, productKey, true);
      if (!product) throw new AppError('NOT_FOUND', 'Product not found');
      if (product.status === 'retired') {
        throw new AppError('CONFLICT', 'Cannot add plans to a retired product');
      }
      if ((await repo.countPlans(trx, product.product_id)) >= repo.MAX_PLANS_PER_PRODUCT) {
        throw new AppError('CONFLICT', 'Plan limit reached for this product');
      }
      const row = await repo.insertPlan(trx, {
        product_id: product.product_id,
        plan_key: input.planKey,
        display_name: input.displayName,
        currency: input.currency,
        price_minor: input.priceMinor,
        billing_interval: input.billingInterval,
        trial_days: input.trialDays,
        grace_days: input.graceDays,
        read_only_days: input.readOnlyDays,
        modules: input.modules,
        quotas_json: JSON.stringify(input.quotas),
      });
      await appendAudit(trx, {
        ...actorAudit(actor),
        actionKey: 'plan.created',
        targetType: 'product_plan',
        targetId: row.plan_id,
        organizationId: null,
        productId: product.product_id,
        requestId: ctx.requestId,
        metadata: { planKey: row.plan_key },
      });
      return { status: 201, body: toPlanDto(row) };
    },
  );
}

export async function listPlans(db: Kysely<Database>, productKey: string): Promise<PlanDto[]> {
  const product = await getProduct(db, productKey);
  return (await repo.listPlans(db, product.product_id)).map(toPlanDto);
}

/** Dynamic telemetry allow-list entry (CLAUDE.md §4: no hardcoded product/metric enums). */
export async function registerMetric(
  db: Kysely<Database>,
  actor: AdminPrincipal,
  productKey: string,
  input: CreateMetricInput,
  ctx: CommandContext,
): Promise<IdempotentResult<MetricDto>> {
  return runIdempotent(
    db,
    {
      organizationId: null,
      scope: `admin:${actor.adminId}:metric.register`,
      key: ctx.idempotencyKey,
      fingerprint: requestFingerprint({ op: 'metric.register', productKey, input }),
    },
    async (trx) => {
      const product = await repo.findProductByKey(trx, productKey);
      if (!product) throw new AppError('NOT_FOUND', 'Product not found');
      const row = await repo.insertMetric(trx, {
        product_id: product.product_id,
        metric_key: input.metricKey,
        description: input.description,
        unit: input.unit,
        max_daily: input.maxDaily,
      });
      await appendAudit(trx, {
        ...actorAudit(actor),
        actionKey: 'telemetry_metric.registered',
        targetType: 'telemetry_metric',
        targetId: null,
        organizationId: null,
        productId: product.product_id,
        requestId: ctx.requestId,
        metadata: { metricKey: row.metric_key },
      });
      return { status: 201, body: toMetricDto(row) };
    },
  );
}
