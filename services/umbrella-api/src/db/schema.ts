import type { ColumnType, Generated } from 'kysely';
import type { ActorKind, ReasonCategory, SubscriptionState } from '@suntek/contracts';

/** Kysely table types for umbrella_db, keyed "schema.table". Mirrors migrations 0001–0006. */
type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;
type CreatedAt = ColumnType<Date, Date | string | undefined, never>;
type BigintString = ColumnType<
  string,
  string | bigint | number | undefined,
  string | bigint | number
>;
type Json<T> = ColumnType<T, string, string>;

export interface SchemaMigrationsTable {
  version: number;
  name: string;
  checksum: string;
  applied_at: CreatedAt;
}

export interface PlatformAdminsTable {
  admin_id: Generated<string>;
  identity_id: string;
  admin_role: 'super_admin' | 'billing_ops' | 'support_ops' | 'auditor';
  mfa_secret_ciphertext: Buffer;
  status: Generated<'active' | 'suspended' | 'disabled'>;
  created_at: CreatedAt;
}

export interface PlatformAdminSessionsTable {
  sid: Generated<string>;
  admin_id: string;
  token_family_id: string;
  refresh_token_hash: Buffer | null;
  mfa_verified_at: Timestamp | null;
  created_at: CreatedAt;
  rotated_at: Timestamp | null;
  expires_at: Timestamp;
  revoked_at: Timestamp | null;
  revoke_reason: string | null;
  last_seen_at: Timestamp | null;
}

export interface ProductsTable {
  product_id: Generated<string>;
  product_key: string;
  display_name: string;
  integration_mode: 'first_party' | 'standalone';
  status: Generated<'draft' | 'active' | 'maintenance' | 'retired'>;
  version: ColumnType<string, string | number | undefined, string | number>;
  protocol_version: Generated<string>;
  manifest_url: string | null;
  manifest_version: string | null;
  manifest_sha256: Buffer | null;
  health_url: string | null;
  provision_url: string | null;
  export_url: string | null;
  lifecycle_url: string | null;
  default_retention_days: Generated<number>;
  offline_lease_max_seconds: Generated<number>;
  created_at: CreatedAt;
  updated_at: Generated<Date>;
}

export interface ProductPlansTable {
  plan_id: Generated<string>;
  product_id: string;
  plan_key: string;
  display_name: string;
  currency: Generated<string>;
  price_minor: BigintString;
  billing_interval: 'month' | 'year' | 'one_time' | 'free';
  trial_days: Generated<number>;
  grace_days: Generated<number>;
  read_only_days: Generated<number>;
  modules: Generated<string[]>;
  quotas_json: Json<Record<string, number>>;
  is_active: Generated<boolean>;
  created_at: CreatedAt;
}

export interface TelemetryMetricCatalogTable {
  product_id: string;
  metric_key: string;
  description: string;
  unit: 'count' | 'bytes' | 'milliseconds' | 'basis_points';
  max_daily: BigintString;
  enabled: Generated<boolean>;
}

export interface CustomersTable {
  customer_id: Generated<string>;
  customer_key: string;
  display_name: string;
  billing_email_ciphertext: Buffer;
  billing_phone_ciphertext: Buffer | null;
  billing_country: Generated<string>;
  status: Generated<'pending' | 'active' | 'suspended' | 'closed'>;
  created_at: CreatedAt;
}

export interface LegalEntitiesTable {
  legal_entity_id: Generated<string>;
  customer_id: string;
  group_id: string | null;
  legal_name: string;
  jurisdiction: Generated<string>;
  tax_identifier_ciphertext: Buffer | null;
  created_at: CreatedAt;
}

export interface OrganizationsTable {
  organization_id: Generated<string>;
  customer_id: string;
  legal_entity_id: string;
  parent_organization_id: string | null;
  org_key: string;
  display_name: string;
  timezone: Generated<string>;
  status: Generated<'pending' | 'active' | 'suspended' | 'closed'>;
  created_at: CreatedAt;
}

export interface BranchesTable {
  branch_id: Generated<string>;
  organization_id: string;
  branch_key: string;
  display_name: string;
  status: Generated<'active' | 'inactive' | 'closed'>;
  address_ciphertext: Buffer | null;
  created_at: CreatedAt;
}

export interface InvitesTable {
  invite_id: Generated<string>;
  organization_id: string;
  intended_email_lookup_hash: Buffer | null;
  grants_owner: Generated<boolean>;
  token_hash: Buffer;
  created_by: string;
  expires_at: Timestamp;
  consumed_at: Timestamp | null;
  revoked_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface SubscriptionsTable {
  subscription_id: Generated<string>;
  organization_id: string;
  product_id: string;
  plan_id: string;
  state: SubscriptionState;
  state_reason_code: string;
  state_reason_category: ReasonCategory;
  version: ColumnType<string, string | number | undefined, string | number>;
  legal_hold: Generated<boolean>;
  legal_hold_reason: string | null;
  maintenance_mode: Generated<boolean>;
  starts_at: Generated<Date>;
  trial_ends_at: Timestamp | null;
  grace_until: Timestamp | null;
  read_only_until: Timestamp | null;
  deactivated_at: Timestamp | null;
  retention_until: Timestamp | null;
  changed_by: string | null;
  changed_at: Generated<Date>;
}

export interface QuotaCountersTable {
  organization_id: string;
  product_id: string;
  quota_key: string;
  used: BigintString;
  updated_at: Generated<Date>;
}

export interface SubscriptionHistoryTable {
  history_id: Generated<string>;
  organization_id: string;
  product_id: string;
  subscription_id: string;
  from_state: SubscriptionState | null;
  to_state: SubscriptionState;
  from_version: string | number | null;
  to_version: string | number;
  actor_kind: ActorKind;
  actor_identity_id: string | null;
  reason_code: string;
  reason_category: ReasonCategory;
  reason_text: string | null;
  request_id: string | null;
  created_at: CreatedAt;
}

export interface LegalHoldHistoryTable {
  hold_event_id: Generated<string>;
  subscription_id: string;
  enabled: boolean;
  reason: string;
  actor_identity_id: string | null;
  approved_by: string | null;
  occurred_at: CreatedAt;
}

export interface OutboxEventsTable {
  event_id: Generated<string>;
  aggregate_type: string;
  aggregate_id: string;
  aggregate_version: string | number;
  event_type: string;
  schema_version: Generated<number>;
  payload: Json<Record<string, unknown>>;
  status: Generated<'pending' | 'leased' | 'published' | 'dead'>;
  attempts: Generated<number>;
  available_at: Generated<Date>;
  lease_owner: string | null;
  lease_until: Timestamp | null;
  published_at: Timestamp | null;
  last_error_code: string | null;
  created_at: CreatedAt;
}

export interface AuditEventsTable {
  audit_id: Generated<string>;
  actor_identity_id: string | null;
  actor_kind: ActorKind;
  action_key: string;
  target_type: string;
  target_id: string | null;
  organization_id: string | null;
  product_id: string | null;
  grant_id: string | null;
  request_id: string;
  reason_code: string | null;
  metadata: Json<Record<string, unknown>>;
  occurred_at: Generated<Date>;
}

export interface IdempotencyRecordsTable {
  idempotency_id: Generated<string>;
  organization_id: string | null;
  scope_key: string;
  idempotency_key: string;
  request_sha256: Buffer;
  response_status: number | null;
  response_body: Json<unknown> | null;
  created_at: CreatedAt;
  expires_at: Timestamp;
}

export interface Database {
  'public.schema_migrations': SchemaMigrationsTable;
  'identity.platform_admins': PlatformAdminsTable;
  'identity.platform_admin_sessions': PlatformAdminSessionsTable;
  'umbrella.products': ProductsTable;
  'umbrella.product_plans': ProductPlansTable;
  'umbrella.telemetry_metric_catalog': TelemetryMetricCatalogTable;
  'umbrella.customers': CustomersTable;
  'umbrella.legal_entities': LegalEntitiesTable;
  'umbrella.organizations': OrganizationsTable;
  'umbrella.branches': BranchesTable;
  'umbrella.invites': InvitesTable;
  'umbrella.subscriptions': SubscriptionsTable;
  'umbrella.organization_quota_counters': QuotaCountersTable;
  'umbrella.subscription_history': SubscriptionHistoryTable;
  'umbrella.legal_hold_history': LegalHoldHistoryTable;
  'umbrella.outbox_events': OutboxEventsTable;
  'umbrella.audit_events': AuditEventsTable;
  'umbrella.idempotency_records': IdempotencyRecordsTable;
}
