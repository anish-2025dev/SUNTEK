-- Umbrella events (V4 §6 part 6): telemetry, support grants, outbox, consumer inbox, audit,
-- idempotency. Webhook endpoint/delivery tables arrive with the delivery worker (Sprint 3).

create table umbrella.telemetry_daily_rollups (
  rollup_date     date not null,
  product_id      uuid not null,
  organization_id uuid not null references umbrella.organizations (organization_id) on delete restrict,
  metric_key      text not null,
  metric_value    bigint not null check (metric_value >= 0),
  ingested_at     timestamptz not null default now(),
  primary key (rollup_date, product_id, organization_id, metric_key),
  foreign key (product_id, metric_key) references umbrella.telemetry_metric_catalog (product_id, metric_key) on delete restrict
);
create index telemetry_rollups_org_idx on umbrella.telemetry_daily_rollups (organization_id, rollup_date desc);

create table umbrella.support_grants (
  grant_id             uuid primary key default uuidv7(),
  organization_id      uuid not null references umbrella.organizations (organization_id) on delete restrict,
  product_id           uuid not null references umbrella.products (product_id) on delete restrict,
  requested_by         uuid not null references identity.identities (identity_id) on delete restrict,
  approved_by          uuid references identity.identities (identity_id) on delete restrict,
  operator_identity_id uuid not null references identity.identities (identity_id) on delete restrict,
  ticket_ref           text not null check (ticket_ref ~ '^[A-Za-z0-9_-]{2,64}$'),
  reason               text not null check (length(reason) between 5 and 500),
  scopes               text[] not null check (cardinality(scopes) > 0
                         and scopes <@ array['read:config', 'read:operational', 'read:audit', 'write:config']::text[]),
  status               umbrella.support_status not null default 'requested',
  starts_at            timestamptz,
  expires_at           timestamptz not null,
  revoked_at           timestamptz,
  created_at           timestamptz not null default now(),
  check (expires_at > created_at),
  check (starts_at is null or expires_at <= starts_at + interval '120 minutes'),
  check (status not in ('approved', 'active') or approved_by is not null),
  check (approved_by is null or approved_by <> operator_identity_id)
);
create index support_grants_org_idx on umbrella.support_grants (organization_id, status, created_at desc);

create table umbrella.outbox_events (
  event_id          uuid primary key default uuidv7(),
  aggregate_type    text not null check (aggregate_type ~ '^[a-z][a-z_]{1,63}$'),
  aggregate_id      uuid not null,
  aggregate_version bigint not null,
  event_type        text not null check (event_type ~ '^[a-z][a-z0-9_.]{2,127}$'),
  schema_version    integer not null default 1,
  payload           jsonb not null check (jsonb_typeof(payload) = 'object'),
  status            umbrella.outbox_status not null default 'pending',
  attempts          integer not null default 0 check (attempts >= 0),
  available_at      timestamptz not null default now(),
  lease_owner       text,
  lease_until       timestamptz,
  published_at      timestamptz,
  last_error_code   text,
  created_at        timestamptz not null default now(),
  unique (aggregate_type, aggregate_id, aggregate_version, event_type),
  check (status <> 'leased' or (lease_owner is not null and lease_until is not null)),
  check (status <> 'published' or published_at is not null)
);
create index outbox_due_idx on umbrella.outbox_events (available_at, created_at) where status in ('pending', 'leased');

create table umbrella.processed_events (
  consumer_name text not null check (consumer_name ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  event_id      uuid not null,
  processed_at  timestamptz not null default now(),
  primary key (consumer_name, event_id)
);

create table umbrella.audit_events (
  audit_id          uuid primary key default uuidv7(),
  actor_identity_id uuid references identity.identities (identity_id) on delete restrict,
  actor_kind        umbrella.actor_kind not null,
  action_key        text not null check (action_key ~ '^[a-z][a-z0-9_.]{2,127}$'),
  target_type       text not null,
  target_id         uuid,
  organization_id   uuid references umbrella.organizations (organization_id) on delete restrict,
  product_id        uuid references umbrella.products (product_id) on delete restrict,
  grant_id          uuid references umbrella.support_grants (grant_id) on delete restrict,
  request_id        text not null,
  reason_code       text,
  metadata          jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  occurred_at       timestamptz not null default now()
);
create index audit_org_time_idx on umbrella.audit_events (organization_id, occurred_at desc, audit_id desc);
create index audit_time_idx on umbrella.audit_events (occurred_at desc, audit_id desc);

-- Idempotency: tenant identity is part of uniqueness (owner decision 6).
create table umbrella.idempotency_records (
  idempotency_id  uuid primary key default uuidv7(),
  organization_id uuid references umbrella.organizations (organization_id) on delete restrict,
  scope_key       text not null check (length(scope_key) between 3 and 200),
  idempotency_key text not null check (idempotency_key ~ '^[A-Za-z0-9_-]{16,128}$'),
  request_sha256  bytea not null check (octet_length(request_sha256) = 32),
  response_status integer,
  response_body   jsonb,
  created_at      timestamptz not null default now(),
  expires_at      timestamptz not null,
  check (expires_at > created_at)
);
create unique index idempotency_tenant_uq on umbrella.idempotency_records (organization_id, scope_key, idempotency_key)
  where organization_id is not null;
create unique index idempotency_global_uq on umbrella.idempotency_records (scope_key, idempotency_key)
  where organization_id is null;
create index idempotency_expiry_idx on umbrella.idempotency_records (organization_id, scope_key, expires_at);
