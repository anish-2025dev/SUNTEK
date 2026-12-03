-- Umbrella core (V4 §6 parts 2–5): catalog, hierarchy, memberships, RBAC, sessions, invites,
-- subscriptions, quotas, history, legal hold, agreements. Billing tables arrive in Sprint 6.

create type umbrella.integration_mode as enum ('first_party', 'standalone');
create type umbrella.product_status as enum ('draft', 'active', 'maintenance', 'retired');
create type umbrella.org_status as enum ('pending', 'active', 'suspended', 'closed');
create type umbrella.member_status as enum ('invited', 'active', 'suspended', 'removed');
create type umbrella.subscription_state as enum (
  'trial', 'active', 'grace_period', 'read_only', 'suspended', 'deactivated', 'archived_deleted'
);
create type umbrella.agreement_status as enum ('draft', 'published', 'retired');
create type umbrella.support_status as enum ('requested', 'approved', 'active', 'revoked', 'expired', 'denied');
create type umbrella.outbox_status as enum ('pending', 'leased', 'published', 'dead');
create type umbrella.actor_kind as enum ('platform_admin', 'billing_webhook', 'scheduler', 'system', 'support');

-- 2. Product catalog, plans, telemetry allow-list ----------------------------------------------
create table umbrella.products (
  product_id               uuid primary key default gen_random_uuid(),
  product_key              text not null unique check (product_key ~ '^[a-z][a-z0-9-]{1,47}$'),
  display_name             text not null check (length(display_name) between 2 and 120),
  integration_mode         umbrella.integration_mode not null,
  status                   umbrella.product_status not null default 'draft',
  version                  bigint not null default 1 check (version > 0),
  protocol_version         text not null default '1.0' check (protocol_version ~ '^[0-9]+\.[0-9]+$'),
  manifest_url             text check (manifest_url is null or manifest_url ~ '^https://'),
  manifest_version         text,
  manifest_sha256          bytea check (manifest_sha256 is null or octet_length(manifest_sha256) = 32),
  health_url               text check (health_url is null or health_url ~ '^https://'),
  provision_url            text check (provision_url is null or provision_url ~ '^https://'),
  export_url               text check (export_url is null or export_url ~ '^https://'),
  lifecycle_url            text check (lifecycle_url is null or lifecycle_url ~ '^https://'),
  default_retention_days   integer not null default 365 check (default_retention_days between 30 and 3650),
  offline_lease_max_seconds integer not null default 14400 check (offline_lease_max_seconds between 0 and 604800),
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  check (integration_mode <> 'first_party' or manifest_url is not null)
);
create index products_keyset_idx on umbrella.products (created_at, product_id);

create table umbrella.product_plans (
  plan_id          uuid primary key default gen_random_uuid(),
  product_id       uuid not null references umbrella.products (product_id) on delete restrict,
  plan_key         text not null check (plan_key ~ '^[a-z][a-z0-9-]{1,47}$'),
  display_name     text not null check (length(display_name) between 2 and 120),
  currency         char(3) not null default 'INR' check (currency ~ '^[A-Z]{3}$'),
  price_minor      bigint not null default 0 check (price_minor >= 0),
  billing_interval text not null check (billing_interval in ('month', 'year', 'one_time', 'free')),
  trial_days       integer not null default 14 check (trial_days between 0 and 365),
  grace_days       integer not null default 7 check (grace_days between 0 and 90),
  read_only_days   integer not null default 30 check (read_only_days between 0 and 365),
  modules          text[] not null default array[]::text[],
  quotas_json      jsonb not null default '{}'::jsonb check (jsonb_typeof(quotas_json) = 'object'),
  is_active        boolean not null default true,
  created_at       timestamptz not null default now(),
  unique (product_id, plan_key),
  unique (product_id, plan_id)
);

create table umbrella.telemetry_metric_catalog (
  product_id  uuid not null references umbrella.products (product_id) on delete restrict,
  metric_key  text not null check (metric_key ~ '^[a-z][a-z0-9_]{1,60}$'),
  description text not null check (length(description) between 2 and 300),
  unit        text not null check (unit in ('count', 'bytes', 'milliseconds', 'basis_points')),
  max_daily   bigint not null default 1000000000 check (max_daily > 0),
  enabled     boolean not null default true,
  primary key (product_id, metric_key)
);

-- 3. Customer, group, legal entity, organization, branch -----------------------------------------
create table umbrella.customers (
  customer_id             uuid primary key default gen_random_uuid(),
  customer_key            text not null unique check (customer_key ~ '^[a-z][a-z0-9-]{1,47}$'),
  display_name            text not null check (length(display_name) between 2 and 200),
  billing_email_ciphertext bytea not null,
  billing_phone_ciphertext bytea,
  billing_country         char(2) not null default 'IN' check (billing_country ~ '^[A-Z]{2}$'),
  status                  umbrella.org_status not null default 'pending',
  created_at              timestamptz not null default now()
);
create index customers_keyset_idx on umbrella.customers (created_at, customer_id);

create table umbrella.customer_groups (
  group_id        uuid primary key default gen_random_uuid(),
  customer_id     uuid not null references umbrella.customers (customer_id) on delete restrict,
  parent_group_id uuid,
  group_name      text not null check (length(group_name) between 2 and 200),
  unique (customer_id, group_id),
  foreign key (customer_id, parent_group_id) references umbrella.customer_groups (customer_id, group_id) on delete restrict
);

create table umbrella.legal_entities (
  legal_entity_id           uuid primary key default gen_random_uuid(),
  customer_id               uuid not null references umbrella.customers (customer_id) on delete restrict,
  group_id                  uuid,
  legal_name                text not null check (length(legal_name) between 2 and 200),
  jurisdiction              char(2) not null default 'IN' check (jurisdiction ~ '^[A-Z]{2}$'),
  tax_identifier_ciphertext bytea,
  created_at                timestamptz not null default now(),
  unique (customer_id, legal_entity_id),
  foreign key (customer_id, group_id) references umbrella.customer_groups (customer_id, group_id) on delete restrict
);

create table umbrella.organizations (
  organization_id        uuid primary key default gen_random_uuid(),
  customer_id            uuid not null references umbrella.customers (customer_id) on delete restrict,
  legal_entity_id        uuid not null,
  parent_organization_id uuid,
  org_key                text not null check (org_key ~ '^[a-z][a-z0-9-]{1,47}$'),
  display_name           text not null check (length(display_name) between 2 and 200),
  timezone               text not null default 'Asia/Kolkata' check (length(timezone) between 3 and 64),
  status                 umbrella.org_status not null default 'pending',
  created_at             timestamptz not null default now(),
  unique (customer_id, organization_id),
  unique (customer_id, org_key),
  foreign key (customer_id, legal_entity_id) references umbrella.legal_entities (customer_id, legal_entity_id) on delete restrict,
  foreign key (customer_id, parent_organization_id) references umbrella.organizations (customer_id, organization_id) on delete restrict
);
create index organizations_keyset_idx on umbrella.organizations (created_at, organization_id);

create table umbrella.branches (
  branch_id         uuid primary key default gen_random_uuid(),
  organization_id   uuid not null references umbrella.organizations (organization_id) on delete restrict,
  branch_key        text not null check (branch_key ~ '^[a-z][a-z0-9-]{1,47}$'),
  display_name      text not null check (length(display_name) between 2 and 200),
  status            text not null default 'active' check (status in ('active', 'inactive', 'closed')),
  address_ciphertext bytea,
  created_at        timestamptz not null default now(),
  unique (organization_id, branch_id),
  unique (organization_id, branch_key)
);

-- 4. Memberships, product-scoped RBAC, sessions, invites -----------------------------------------
create table umbrella.organization_memberships (
  membership_id      uuid primary key default gen_random_uuid(),
  organization_id    uuid not null references umbrella.organizations (organization_id) on delete restrict,
  identity_id        uuid not null references identity.identities (identity_id) on delete restrict,
  status             umbrella.member_status not null default 'invited',
  is_owner           boolean not null default false,
  is_primary_billing boolean not null default false,
  membership_version bigint not null default 1 check (membership_version > 0),
  created_at         timestamptz not null default now(),
  unique (organization_id, identity_id),
  unique (organization_id, membership_id),
  unique (organization_id, membership_id, identity_id)
);
create index organization_memberships_identity_idx on umbrella.organization_memberships (identity_id) where status = 'active';
create unique index one_primary_billing_owner_per_org
  on umbrella.organization_memberships (organization_id) where is_primary_billing and status = 'active';

create table umbrella.roles (
  role_id         uuid primary key default gen_random_uuid(),
  organization_id uuid not null references umbrella.organizations (organization_id) on delete restrict,
  product_id      uuid not null references umbrella.products (product_id) on delete restrict,
  role_key        text not null check (role_key ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  display_name    text not null,
  is_system       boolean not null default false,
  unique (organization_id, product_id, role_id),
  unique (organization_id, product_id, role_key)
);

create table umbrella.permissions (
  permission_key text primary key check (permission_key ~ '^[a-z][a-z0-9_.:-]{2,127}$'),
  description    text not null
);

create table umbrella.role_permissions (
  organization_id uuid not null,
  product_id      uuid not null,
  role_id         uuid not null,
  permission_key  text not null references umbrella.permissions (permission_key) on delete restrict,
  primary key (role_id, permission_key),
  foreign key (organization_id, product_id, role_id) references umbrella.roles (organization_id, product_id, role_id) on delete cascade
);
create index role_permissions_org_idx on umbrella.role_permissions (organization_id, role_id);

create table umbrella.membership_roles (
  membership_role_id uuid primary key default gen_random_uuid(),
  organization_id    uuid not null,
  product_id         uuid not null,
  membership_id      uuid not null,
  role_id            uuid not null,
  branch_id          uuid,
  granted_by         uuid references identity.identities (identity_id) on delete restrict,
  expires_at         timestamptz,
  created_at         timestamptz not null default now(),
  foreign key (organization_id, membership_id) references umbrella.organization_memberships (organization_id, membership_id) on delete cascade,
  foreign key (organization_id, product_id, role_id) references umbrella.roles (organization_id, product_id, role_id) on delete restrict,
  foreign key (organization_id, branch_id) references umbrella.branches (organization_id, branch_id) on delete restrict
);
create unique index membership_roles_org_scope_uq on umbrella.membership_roles (membership_id, role_id) where branch_id is null;
create unique index membership_roles_branch_scope_uq on umbrella.membership_roles (membership_id, role_id, branch_id) where branch_id is not null;
create index membership_roles_org_idx on umbrella.membership_roles (organization_id, membership_id);

-- Customer sessions: scoped to (identity, org, membership), not to one product (V4 defect #7).
create table identity.sessions (
  sid                uuid primary key default uuidv7(),
  identity_id        uuid not null references identity.identities (identity_id) on delete restrict,
  organization_id    uuid,
  membership_id      uuid,
  token_family_id    uuid not null,
  refresh_token_hash bytea unique check (refresh_token_hash is null or octet_length(refresh_token_hash) = 32),
  rotated_at         timestamptz,
  created_at         timestamptz not null default now(),
  expires_at         timestamptz not null,
  revoked_at         timestamptz,
  revoke_reason      text,
  last_seen_at       timestamptz,
  ip_hash            bytea,
  user_agent_hash    bytea,
  check (expires_at > created_at),
  check ((organization_id is null and membership_id is null) or (organization_id is not null and membership_id is not null)),
  foreign key (organization_id, membership_id, identity_id)
    references umbrella.organization_memberships (organization_id, membership_id, identity_id) on delete restrict
);
create index sessions_active_idx on identity.sessions (identity_id, expires_at) where revoked_at is null;
create index sessions_family_idx on identity.sessions (token_family_id);

-- OAuth clients (patient_portal removed: HealthOS owns patient auth, ADR 0005).
create table identity.oauth_clients (
  oauth_client_pk    uuid primary key default gen_random_uuid(),
  client_id          text not null unique check (client_id ~ '^[a-z][a-z0-9._-]{2,63}$'),
  product_id         uuid references umbrella.products (product_id) on delete restrict,
  client_kind        text not null check (client_kind in ('console', 'shell', 'product')),
  client_type        text not null check (client_type in ('public', 'confidential')),
  redirect_uris      text[] not null check (cardinality(redirect_uris) > 0),
  allowed_scopes     text[] not null,
  allowed_audiences  text[] not null,
  pkce_required      boolean not null default true check (pkce_required = true),
  client_secret_hash text,
  jwks_uri           text check (jwks_uri is null or jwks_uri ~ '^https://'),
  is_active          boolean not null default true,
  created_at         timestamptz not null default now(),
  check ((client_type = 'public' and client_secret_hash is null)
      or (client_type = 'confidential' and (client_secret_hash is not null or jwks_uri is not null))),
  check (client_kind <> 'product' or product_id is not null)
);

create table umbrella.invites (
  invite_id                 uuid primary key default uuidv7(),
  organization_id           uuid not null references umbrella.organizations (organization_id) on delete restrict,
  intended_email_lookup_hash bytea check (intended_email_lookup_hash is null or octet_length(intended_email_lookup_hash) = 32),
  grants_owner              boolean not null default false,
  token_hash                bytea not null unique check (octet_length(token_hash) = 32),
  created_by                uuid not null references identity.identities (identity_id) on delete restrict,
  expires_at                timestamptz not null,
  consumed_at               timestamptz,
  revoked_at                timestamptz,
  created_at                timestamptz not null default now(),
  check (expires_at > created_at),
  check (expires_at <= created_at + interval '30 days')
);
create index invites_org_idx on umbrella.invites (organization_id, created_at desc);

-- 5. Subscriptions, quotas, history, legal hold --------------------------------------------------
create table umbrella.subscriptions (
  subscription_id       uuid primary key default gen_random_uuid(),
  organization_id       uuid not null references umbrella.organizations (organization_id) on delete restrict,
  product_id            uuid not null references umbrella.products (product_id) on delete restrict,
  plan_id               uuid not null,
  state                 umbrella.subscription_state not null,
  state_reason_code     text not null check (state_reason_code ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  state_reason_category text not null check (state_reason_category in ('commercial', 'security', 'compliance', 'operator', 'system')),
  version               bigint not null default 1 check (version > 0),
  legal_hold            boolean not null default false,
  legal_hold_reason     text,
  maintenance_mode      boolean not null default false,
  starts_at             timestamptz not null default now(),
  trial_ends_at         timestamptz,
  grace_until           timestamptz,
  read_only_until       timestamptz,
  deactivated_at        timestamptz,
  retention_until       timestamptz,
  changed_by            uuid references identity.identities (identity_id) on delete restrict,
  changed_at            timestamptz not null default now(),
  unique (organization_id, product_id),
  unique (organization_id, product_id, subscription_id),
  unique (subscription_id, organization_id, product_id),
  foreign key (product_id, plan_id) references umbrella.product_plans (product_id, plan_id) on delete restrict,
  check (state <> 'trial' or trial_ends_at is not null),
  check (state <> 'grace_period' or grace_until is not null),
  check (state <> 'deactivated' or deactivated_at is not null),
  check (retention_until is null or deactivated_at is not null),
  check (not legal_hold or legal_hold_reason is not null)
);
create index subscriptions_purge_due_idx on umbrella.subscriptions (retention_until)
  where state = 'deactivated' and legal_hold = false;
create index subscriptions_product_state_idx on umbrella.subscriptions (product_id, state);

create table umbrella.organization_quota_counters (
  organization_id uuid not null,
  product_id      uuid not null,
  quota_key       text not null check (quota_key ~ '^[a-z][a-z0-9_]{1,63}$'),
  used            bigint not null default 0 check (used >= 0),
  updated_at      timestamptz not null default now(),
  primary key (organization_id, product_id, quota_key),
  foreign key (organization_id, product_id) references umbrella.subscriptions (organization_id, product_id) on delete cascade
);

create table umbrella.subscription_history (
  history_id         uuid primary key default uuidv7(),
  organization_id    uuid not null,
  product_id         uuid not null,
  subscription_id    uuid not null,
  from_state         umbrella.subscription_state,
  to_state           umbrella.subscription_state not null,
  from_version       bigint,
  to_version         bigint not null,
  actor_kind         umbrella.actor_kind not null,
  actor_identity_id  uuid references identity.identities (identity_id) on delete restrict,
  reason_code        text not null,
  reason_category    text not null check (reason_category in ('commercial', 'security', 'compliance', 'operator', 'system')),
  reason_text        text check (reason_text is null or length(reason_text) <= 500),
  request_id         text,
  created_at         timestamptz not null default now(),
  unique (subscription_id, to_version),
  foreign key (organization_id, product_id, subscription_id)
    references umbrella.subscriptions (organization_id, product_id, subscription_id) on delete restrict
);
create index subscription_history_org_idx
  on umbrella.subscription_history (organization_id, product_id, created_at desc, history_id desc);

create table umbrella.legal_hold_history (
  hold_event_id     uuid primary key default uuidv7(),
  subscription_id   uuid not null references umbrella.subscriptions (subscription_id) on delete restrict,
  enabled           boolean not null,
  reason            text not null check (length(reason) between 3 and 500),
  actor_identity_id uuid references identity.identities (identity_id) on delete restrict,
  approved_by       uuid references identity.identities (identity_id) on delete restrict,
  occurred_at       timestamptz not null default now()
);
create index legal_hold_history_sub_idx on umbrella.legal_hold_history (subscription_id, occurred_at desc);

-- Agreements (immutable once published) ----------------------------------------------------------
create table umbrella.product_agreements (
  agreement_id        uuid primary key default gen_random_uuid(),
  product_id          uuid not null references umbrella.products (product_id) on delete restrict,
  agreement_key       text not null check (agreement_key ~ '^[a-z][a-z0-9-]{1,47}$'),
  version             integer not null check (version > 0),
  status              umbrella.agreement_status not null default 'draft',
  immutable_object_key text not null,
  body_sha256         bytea not null check (octet_length(body_sha256) = 32),
  published_at        timestamptz,
  created_by          uuid not null references identity.identities (identity_id) on delete restrict,
  created_at          timestamptz not null default now(),
  unique (product_id, agreement_key, version),
  unique (product_id, agreement_id),
  check (status = 'draft' or published_at is not null)
);
create unique index one_current_published_agreement
  on umbrella.product_agreements (product_id, agreement_key) where status = 'published';

create table umbrella.agreement_acceptances (
  acceptance_id   uuid primary key default uuidv7(),
  organization_id uuid not null references umbrella.organizations (organization_id) on delete restrict,
  product_id      uuid not null,
  agreement_id    uuid not null,
  accepted_by     uuid not null references identity.identities (identity_id) on delete restrict,
  accepted_as     text not null check (accepted_as in ('owner', 'authorized_signatory')),
  accepted_at     timestamptz not null default now(),
  accepted_sha256 bytea not null check (octet_length(accepted_sha256) = 32),
  evidence_ref    text,
  unique (organization_id, agreement_id),
  foreign key (product_id, agreement_id) references umbrella.product_agreements (product_id, agreement_id) on delete restrict
);
