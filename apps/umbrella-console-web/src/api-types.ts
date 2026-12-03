import type {
  ProductStatus,
  ProductUiManifest,
  ReasonCategory,
  SubscriptionState,
} from '@suntek/contracts';

/** Response shapes of umbrella-api `/v1/admin/*` (docs/openapi/umbrella-api.json). */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface Product {
  productId: string;
  productKey: string;
  displayName: string;
  integrationMode: 'first_party' | 'standalone';
  status: ProductStatus;
  version: number;
  manifestUrl: string | null;
  activeManifestId: string | null;
  defaultRetentionDays: number;
  offlineLeaseMaxSeconds: number;
  createdAt: string;
}

export interface Plan {
  planId: string;
  planKey: string;
  displayName: string;
  currency: string;
  /** Minor units (paise) as a decimal string: never a float. */
  priceMinor: string;
  billingInterval: 'month' | 'year' | 'one_time' | 'free';
  trialDays: number;
  graceDays: number;
  readOnlyDays: number;
  isActive: boolean;
}

export interface Manifest {
  manifestId: string;
  manifestSha256: string;
  manifest: ProductUiManifest;
  active: boolean;
  createdAt: string;
}

export interface Agreement {
  agreementId: string;
  agreementKey: string;
  version: number;
  title: string | null;
  contentType: 'text/markdown' | 'application/pdf' | null;
  status: 'draft' | 'published' | 'retired';
  bodySha256: string;
  publishedAt: string | null;
  createdAt: string;
}

export interface AgreementContent {
  agreementId: string;
  contentType: 'text/markdown' | 'application/pdf';
  bodySha256: string;
  bodyBase64: string;
}

export type OrganizationStatus = 'pending' | 'active' | 'suspended' | 'closed';

export interface Organization {
  organizationId: string;
  orgKey: string;
  displayName: string;
  timezone: string;
  status: OrganizationStatus;
  version: number;
  statusReasonCode: string | null;
  createdAt: string;
}

export interface Subscription {
  subscriptionId: string;
  productKey: string;
  state: SubscriptionState;
  stateReasonCode: string;
  stateReasonCategory: ReasonCategory;
  version: number;
  legalHold: boolean;
  maintenanceMode: boolean;
  changedAt: string;
}

export interface OrganizationDetail extends Organization {
  customerDisplayName: string;
  subscriptions: Subscription[];
}

export interface OnboardResult {
  organizationId: string;
  ownerInvite: { inviteId: string; expiresAt: string; token: string | null };
  subscriptions: Subscription[];
}

export interface HistoryItem {
  historyId: string;
  fromState: SubscriptionState | null;
  toState: SubscriptionState;
  toVersion: number;
  actorKind: string;
  reasonCode: string;
  reasonCategory: ReasonCategory;
  reasonText: string | null;
  createdAt: string;
}

export interface AuditEvent {
  auditId: string;
  actorKind: string;
  actionKey: string;
  targetType: string;
  targetId: string | null;
  organizationId: string | null;
  reasonCode: string | null;
  requestId: string;
  occurredAt: string;
}

export interface WebhookEndpoint {
  endpointId: string;
  productKey: string;
  organizationId: string | null;
  url: string;
  eventTypes: string[];
  status: 'active' | 'disabled';
  version: number;
  previousSecretExpiresAt: string | null;
  createdAt: string;
}

export interface WebhookWithSecret {
  endpoint: WebhookEndpoint;
  secret: string | null;
}

export interface WebhookDelivery {
  deliveryId: string;
  eventType: string;
  status: 'pending' | 'leased' | 'delivered' | 'dead';
  attempts: number;
  lastStatusCode: number | null;
  lastErrorCode: string | null;
  deliveredAt: string | null;
  createdAt: string;
}
