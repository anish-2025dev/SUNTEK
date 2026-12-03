import type { ColumnType, Generated } from 'kysely';
import type { ActorKind, ReasonCategory, SubscriptionState } from '@suntek/contracts';

/** Kysely table types for umbrella_db, keyed "schema.table". Mirrors migrations 0001–0010. */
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
  mfa_last_used_step: BigintString | null;
}

export interface IdentitiesTable {
  identity_id: Generated<string>;
  issuer_subject: string;
  email_ciphertext: Buffer | null;
  email_lookup_hash: Buffer | null;
  email_verified_at: Timestamp | null;
  phone_ciphertext: Buffer | null;
  phone_lookup_hash: Buffer | null;
  phone_verified_at: Timestamp | null;
  display_name_ciphertext: Buffer | null;
  password_hash: string | null;
  failed_login_count: Generated<number>;
  locked_until: Timestamp | null;
  status: Generated<'active' | 'locked' | 'disabled'>;
  mfa_level: Generated<number>;
  created_at: CreatedAt;
}

export interface SessionsTable {
  sid: Generated<string>;
  identity_id: string;
  organization_id: string | null;
  membership_id: string | null;
  token_family_id: string;
  refresh_token_hash: Buffer | null;
  rotated_at: Timestamp | null;
  created_at: CreatedAt;
  expires_at: Timestamp;
  revoked_at: Timestamp | null;
  revoke_reason: string | null;
  last_seen_at: Timestamp | null;
  ip_hash: Buffer | null;
  user_agent_hash: Buffer | null;
  mfa_verified_at: Timestamp | null;
  parent_sid: string | null;
  client_id: string | null;
}

export interface OtpChallengesTable {
  challenge_id: Generated<string>;
  identity_id: string | null;
  destination_lookup_hash: Buffer;
  code_hash: Buffer;
  purpose: 'login' | 'step_up' | 'phone_verify' | 'recovery';
  attempts: Generated<number>;
  max_attempts: Generated<number>;
  expires_at: Timestamp;
  consumed_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface OauthClientsTable {
  oauth_client_pk: Generated<string>;
  client_id: string;
  product_id: string | null;
  client_kind: 'console' | 'shell' | 'product';
  client_type: 'public' | 'confidential';
  redirect_uris: string[];
  allowed_scopes: string[];
  allowed_audiences: string[];
  pkce_required: Generated<boolean>;
  client_secret_hash: string | null;
  jwks_uri: string | null;
  is_active: Generated<boolean>;
  created_at: CreatedAt;
}

export interface TotpFactorsTable {
  identity_id: string;
  secret_ciphertext: Buffer;
  confirmed_at: Timestamp | null;
  last_used_step: BigintString | null;
  created_at: CreatedAt;
}

export interface RecoveryCodesTable {
  recovery_code_id: Generated<string>;
  identity_id: string;
  code_hash: Buffer;
  used_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface MfaChallengesTable {
  challenge_id: Generated<string>;
  identity_id: string;
  admin_id: string | null;
  purpose: 'operator_login' | 'customer_login' | 'enroll_required';
  attempts: Generated<number>;
  expires_at: Timestamp;
  consumed_at: Timestamp | null;
  created_at: CreatedAt;
}

export type SessionKind = 'customer' | 'operator';

export interface RefreshRotationsTable {
  rotation_id: Generated<string>;
  session_kind: SessionKind;
  sid: string;
  token_family_id: string;
  old_hash: Buffer;
  client_op_id: string;
  successor_ciphertext: Buffer;
  created_at: CreatedAt;
}

export interface ConsumedRefreshTokensTable {
  token_hash: Buffer;
  session_kind: SessionKind;
  sid: string;
  token_family_id: string;
  consumed_at: CreatedAt;
}

export interface AuthorizationCodesTable {
  code_hash: Buffer;
  client_id: string;
  identity_id: string;
  parent_sid: string;
  organization_id: string | null;
  redirect_uri: string;
  code_challenge: string;
  nonce: string | null;
  scope: string;
  expires_at: Timestamp;
  consumed_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface RolesTable {
  role_id: Generated<string>;
  organization_id: string;
  product_id: string;
  role_key: string;
  display_name: string;
  is_system: Generated<boolean>;
  mfa_required: Generated<boolean>;
  owner_only: Generated<boolean>;
  catalog_id: string | null;
  retired_at: Timestamp | null;
}

export interface PermissionsTable {
  permission_key: string;
  description: string;
  product_id: string | null;
  owner_only: Generated<boolean>;
}

export interface RolePermissionsTable {
  organization_id: string;
  product_id: string;
  role_id: string;
  permission_key: string;
}

export interface MembershipRolesTable {
  membership_role_id: Generated<string>;
  organization_id: string;
  product_id: string;
  membership_id: string;
  role_id: string;
  branch_id: string | null;
  granted_by: string | null;
  expires_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface OrganizationMembershipsTable {
  membership_id: Generated<string>;
  organization_id: string;
  identity_id: string;
  status: Generated<'invited' | 'active' | 'suspended' | 'removed'>;
  is_owner: Generated<boolean>;
  is_primary_billing: Generated<boolean>;
  membership_version: ColumnType<string, string | number | undefined, string | number>;
  created_at: CreatedAt;
  is_admin: Generated<boolean>;
  invited_by: string | null;
  updated_at: Timestamp | null;
  display_name_ciphertext: Buffer | null;
}

/** Tenant-scoped member directory view (migration 0010): encrypted contact fields only. */
export interface MemberDirectoryView {
  membership_id: string;
  organization_id: string;
  identity_id: string;
  email_ciphertext: Buffer | null;
  phone_ciphertext: Buffer | null;
  phone_verified: boolean;
  has_password: boolean;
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
  active_manifest_id: string | null;
  active_access_catalog_id: string | null;
}

/** Operator-pinned product access catalogs (migration 0010, append-only). */
export interface ProductAccessCatalogsTable {
  catalog_id: Generated<string>;
  product_id: string;
  catalog: unknown;
  catalog_sha256: Buffer;
  created_by: string;
  created_at: CreatedAt;
}

/** Operator-pinned product UI manifests (migration 0009, append-only). */
export interface ProductManifestsTable {
  manifest_id: Generated<string>;
  product_id: string;
  manifest: unknown;
  manifest_sha256: Buffer;
  created_by: string;
  created_at: CreatedAt;
}

export interface ProductAgreementsTable {
  agreement_id: Generated<string>;
  product_id: string;
  agreement_key: string;
  version: number;
  status: Generated<'draft' | 'published' | 'retired'>;
  immutable_object_key: string;
  body_sha256: Buffer;
  published_at: Timestamp | null;
  created_by: string;
  created_at: CreatedAt;
  content_type: 'text/markdown' | 'application/pdf' | null;
  title: string | null;
}

/** Append-only owner sign-offs. */
/** Read-only view: live sessions of the current RLS organization (migration 0009). */
export interface MemberSessionContextView {
  sid: string;
  organization_id: string;
  membership_id: string;
  identity_id: string;
  issuer_subject: string;
  identity_status: 'active' | 'locked' | 'disabled';
}

export interface AgreementAcceptancesTable {
  acceptance_id: Generated<string>;
  organization_id: string;
  product_id: string;
  agreement_id: string;
  accepted_by: string;
  accepted_as: 'owner' | 'authorized_signatory';
  accepted_at: CreatedAt;
  accepted_sha256: Buffer;
  evidence_ref: string | null;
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
  login_code: string | null;
  version: ColumnType<string, string | number | undefined, string | number>;
  status_reason_code: string | null;
  status_changed_at: Timestamp | null;
}

export interface BranchesTable {
  branch_id: Generated<string>;
  organization_id: string;
  branch_key: string;
  display_name: string;
  status: Generated<'active' | 'inactive' | 'closed'>;
  address_ciphertext: Buffer | null;
  created_at: CreatedAt;
  version: ColumnType<string, string | number | undefined, string | number>;
  updated_at: Timestamp | null;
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

export interface ProcessedEventsTable {
  consumer_name: string;
  event_id: string;
  processed_at: CreatedAt;
}

export type WebhookDeliveryStatus = 'pending' | 'leased' | 'delivered' | 'dead';

export interface WebhookEndpointsTable {
  endpoint_id: Generated<string>;
  product_id: string;
  organization_id: string | null;
  url: string;
  event_types: string[];
  secret_ciphertext: Buffer;
  previous_secret_ciphertext: Buffer | null;
  previous_secret_expires_at: Timestamp | null;
  status: Generated<'active' | 'disabled'>;
  version: Generated<number>;
  created_by: string;
  created_at: CreatedAt;
  updated_at: Generated<Date>;
}

export interface WebhookDeliveriesTable {
  delivery_id: Generated<string>;
  endpoint_id: string;
  event_id: string;
  event_type: string;
  payload: Json<Record<string, unknown>>;
  status: Generated<WebhookDeliveryStatus>;
  attempts: Generated<number>;
  next_attempt_at: Generated<Date>;
  lease_owner: string | null;
  lease_until: Timestamp | null;
  last_status_code: number | null;
  last_error_code: string | null;
  delivered_at: Timestamp | null;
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
  'identity.identities': IdentitiesTable;
  'identity.sessions': SessionsTable;
  'identity.otp_challenges': OtpChallengesTable;
  'identity.oauth_clients': OauthClientsTable;
  'identity.totp_factors': TotpFactorsTable;
  'identity.recovery_codes': RecoveryCodesTable;
  'identity.mfa_challenges': MfaChallengesTable;
  'identity.refresh_rotations': RefreshRotationsTable;
  'identity.consumed_refresh_tokens': ConsumedRefreshTokensTable;
  'identity.authorization_codes': AuthorizationCodesTable;
  'umbrella.organization_memberships': OrganizationMembershipsTable;
  'umbrella.member_session_context': MemberSessionContextView;
  'umbrella.roles': RolesTable;
  'umbrella.membership_roles': MembershipRolesTable;
  'umbrella.products': ProductsTable;
  'umbrella.product_plans': ProductPlansTable;
  'umbrella.product_manifests': ProductManifestsTable;
  'umbrella.product_access_catalogs': ProductAccessCatalogsTable;
  'umbrella.permissions': PermissionsTable;
  'umbrella.member_directory': MemberDirectoryView;
  'umbrella.role_permissions': RolePermissionsTable;
  'umbrella.product_agreements': ProductAgreementsTable;
  'umbrella.agreement_acceptances': AgreementAcceptancesTable;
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
  'umbrella.processed_events': ProcessedEventsTable;
  'umbrella.webhook_endpoints': WebhookEndpointsTable;
  'umbrella.webhook_deliveries': WebhookDeliveriesTable;
  'umbrella.audit_events': AuditEventsTable;
  'umbrella.idempotency_records': IdempotencyRecordsTable;
}
