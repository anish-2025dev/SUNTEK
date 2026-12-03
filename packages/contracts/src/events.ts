import { z } from 'zod';
import { REASON_CATEGORIES, SUBSCRIPTION_STATES } from './subscription.js';

/**
 * Event contracts published through the outbox to `stream:umbrella-events` (V4 §10). Payloads are
 * strict and PII-free: identifiers, keys and states only.
 */
const productKey = z.string().regex(/^[a-z][a-z0-9-]{1,47}$/);
const version = z.number().int().positive();
const at = z.iso.datetime({ offset: true });

export const subscriptionStateChangedV1 = z
  .object({
    organizationId: z.uuid(),
    productId: z.uuid(),
    productKey,
    subscriptionId: z.uuid(),
    fromState: z.enum(SUBSCRIPTION_STATES).nullable(),
    toState: z.enum(SUBSCRIPTION_STATES),
    reasonCategory: z.enum(REASON_CATEGORIES),
    version,
    changedAt: at,
  })
  .strict();
export type SubscriptionStateChangedV1 = z.infer<typeof subscriptionStateChangedV1>;

export const subscriptionLegalHoldChangedV1 = z
  .object({
    organizationId: z.uuid(),
    productId: z.uuid(),
    productKey,
    subscriptionId: z.uuid(),
    legalHold: z.boolean(),
    version,
    changedAt: at,
  })
  .strict();
export type SubscriptionLegalHoldChangedV1 = z.infer<typeof subscriptionLegalHoldChangedV1>;

export const subscriptionMaintenanceChangedV1 = z
  .object({
    organizationId: z.uuid(),
    productId: z.uuid(),
    productKey,
    subscriptionId: z.uuid(),
    maintenance: z.boolean(),
    version,
    changedAt: at,
  })
  .strict();
export type SubscriptionMaintenanceChangedV1 = z.infer<typeof subscriptionMaintenanceChangedV1>;

/** Organization suspend/reactivate (plan C5). Carries no product: every product's lease changes. */
export const organizationStatusChangedV1 = z
  .object({
    organizationId: z.uuid(),
    fromStatus: z.enum(['pending', 'active', 'suspended', 'closed']),
    toStatus: z.enum(['pending', 'active', 'suspended', 'closed']),
    version,
    changedAt: at,
  })
  .strict();
export type OrganizationStatusChangedV1 = z.infer<typeof organizationStatusChangedV1>;

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
const agreementKey = z.string().regex(/^[a-z][a-z0-9-]{1,47}$/);

/** A new agreement version is in force; every organization must accept it (plan B5). */
export const agreementPublishedV1 = z
  .object({
    productId: z.uuid(),
    productKey,
    agreementId: z.uuid(),
    agreementKey,
    agreementVersion: z.number().int().positive(),
    bodySha256: sha256Hex,
    publishedAt: at,
  })
  .strict();
export type AgreementPublishedV1 = z.infer<typeof agreementPublishedV1>;

export const agreementAcceptedV1 = z
  .object({
    organizationId: z.uuid(),
    productId: z.uuid(),
    productKey,
    agreementId: z.uuid(),
    agreementKey,
    agreementVersion: z.number().int().positive(),
    acceptedAt: at,
  })
  .strict();
export type AgreementAcceptedV1 = z.infer<typeof agreementAcceptedV1>;

export const productManifestActivatedV1 = z
  .object({
    productId: z.uuid(),
    productKey,
    manifestId: z.uuid(),
    manifestSha256: sha256Hex,
    version,
    activatedAt: at,
  })
  .strict();
export type ProductManifestActivatedV1 = z.infer<typeof productManifestActivatedV1>;

export const organizationOnboardedV1 = z
  .object({
    organizationId: z.uuid(),
    customerId: z.uuid(),
    productKeys: z.array(productKey).max(50),
    onboardedAt: at,
  })
  .strict();
export type OrganizationOnboardedV1 = z.infer<typeof organizationOnboardedV1>;

export const PRODUCT_STATUSES = ['draft', 'active', 'maintenance', 'retired'] as const;
export type ProductStatus = (typeof PRODUCT_STATUSES)[number];

export const productRegisteredV1 = z
  .object({
    productId: z.uuid(),
    productKey,
    integrationMode: z.enum(['first_party', 'standalone']),
    status: z.enum(PRODUCT_STATUSES),
    registeredAt: at,
  })
  .strict();
export type ProductRegisteredV1 = z.infer<typeof productRegisteredV1>;

export const productStatusChangedV1 = z
  .object({
    productId: z.uuid(),
    productKey,
    fromStatus: z.enum(PRODUCT_STATUSES),
    toStatus: z.enum(PRODUCT_STATUSES),
    version,
    changedAt: at,
  })
  .strict();
export type ProductStatusChangedV1 = z.infer<typeof productStatusChangedV1>;

/** Sessions revoked in PostgreSQL; consumers (gateway cache, relay) re-apply `revoked:sid:*`. */
export const sessionsRevokedV1 = z
  .object({
    sessionKind: z.enum(['customer', 'operator']),
    sids: z.array(z.uuid()).min(1).max(1000),
    reason: z.enum([
      'logout',
      'logout_everywhere',
      'refresh_reuse',
      'membership_removed',
      'membership_suspended',
      'organization_suspended',
      'identity_disabled',
      'admin_disabled',
    ]),
    revokedAt: at,
  })
  .strict();
export type SessionsRevokedV1 = z.infer<typeof sessionsRevokedV1>;

/** A membership became active (invite accepted). Identifiers only: products link their own records. */
export const membershipActivatedV1 = z
  .object({
    organizationId: z.uuid(),
    membershipId: z.uuid(),
    isOwner: z.boolean(),
    membershipVersion: version,
    activatedAt: at,
  })
  .strict();
export type MembershipActivatedV1 = z.infer<typeof membershipActivatedV1>;

/** Branch created, renamed, deactivated or closed (plan A6). Products keep a `branch_refs` projection. */
export const branchChangedV1 = z
  .object({
    organizationId: z.uuid(),
    branchId: z.uuid(),
    branchKey: z.string().regex(/^[a-z][a-z0-9-]{1,47}$/),
    status: z.enum(['active', 'inactive', 'closed']),
    version,
    changedAt: at,
  })
  .strict();
export type BranchChangedV1 = z.infer<typeof branchChangedV1>;

/**
 * A member was provisioned, changed (admin flag, roles, status) or removed. Identifiers only: products
 * re-resolve access by `membershipVersion` and link their own records (e.g. HRS employees).
 */
export const memberChangedV1 = z
  .object({
    organizationId: z.uuid(),
    membershipId: z.uuid(),
    change: z.enum([
      'provisioned',
      'roles_changed',
      'admin_changed',
      'suspended',
      'reactivated',
      'removed',
    ]),
    status: z.enum(['invited', 'active', 'suspended', 'removed']),
    membershipVersion: version,
    /** Caller-supplied correlation (e.g. an HRS employee id) for self-service provisioning. */
    correlationId: z.uuid().nullable(),
    changedAt: at,
  })
  .strict();
export type MemberChangedV1 = z.infer<typeof memberChangedV1>;

export const accessCatalogActivatedV1 = z
  .object({
    productId: z.uuid(),
    productKey,
    catalogId: z.uuid(),
    activatedAt: at,
  })
  .strict();
export type AccessCatalogActivatedV1 = z.infer<typeof accessCatalogActivatedV1>;

export const EVENT_TYPES = {
  subscriptionStateChanged: 'subscription.state_changed.v1',
  subscriptionLegalHoldChanged: 'subscription.legal_hold_changed.v1',
  subscriptionMaintenanceChanged: 'subscription.maintenance_changed.v1',
  organizationOnboarded: 'organization.onboarded.v1',
  organizationStatusChanged: 'organization.status_changed.v1',
  agreementPublished: 'agreement.published.v1',
  agreementAccepted: 'agreement.accepted.v1',
  productManifestActivated: 'product.manifest_activated.v1',
  productRegistered: 'product.registered.v1',
  productStatusChanged: 'product.status_changed.v1',
  sessionsRevoked: 'identity.sessions_revoked.v1',
  membershipActivated: 'identity.membership_activated.v1',
  branchChanged: 'organization.branch_changed.v1',
  memberChanged: 'organization.member_changed.v1',
  accessCatalogActivated: 'product.access_catalog_activated.v1',
} as const;

/**
 * Events that may be delivered to external webhook endpoints: product-scoped, PII-free, carrying
 * `productKey`. Identity events are internal only.
 */
export const WEBHOOK_EVENT_TYPES = [
  EVENT_TYPES.subscriptionStateChanged,
  EVENT_TYPES.subscriptionLegalHoldChanged,
  EVENT_TYPES.subscriptionMaintenanceChanged,
  EVENT_TYPES.productStatusChanged,
  EVENT_TYPES.agreementPublished,
  EVENT_TYPES.agreementAccepted,
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];
