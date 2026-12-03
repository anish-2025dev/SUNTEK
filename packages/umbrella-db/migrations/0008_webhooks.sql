-- Sprint 3: signed outbound webhooks to standalone/external apps (V4 §10) and outbox relay grants.
-- Expand-only: new types, tables, indexes, policies and grants. Nothing existing is altered.

create type umbrella.webhook_endpoint_status as enum ('active', 'disabled');
create type umbrella.webhook_delivery_status as enum ('pending', 'leased', 'delivered', 'dead');

-- Endpoints are registered by operators per product, optionally for one organization only.
-- Secrets are encrypted with the field-encryption keys (AAD = endpoint id); the previous secret is
-- kept for a bounded overlap window so receivers can rotate without dropping deliveries.
create table umbrella.webhook_endpoints (
  endpoint_id                uuid primary key default gen_random_uuid(),
  product_id                 uuid not null references umbrella.products (product_id) on delete restrict,
  organization_id            uuid references umbrella.organizations (organization_id) on delete restrict,
  url                        text not null check (url ~ '^https://[^\s/?#@]+(/[^\s#]*)?$' and length(url) <= 2048),
  event_types                text[] not null check (cardinality(event_types) between 1 and 50),
  secret_ciphertext          bytea not null,
  previous_secret_ciphertext bytea,
  previous_secret_expires_at timestamptz,
  status                     umbrella.webhook_endpoint_status not null default 'active',
  version                    integer not null default 1 check (version >= 1),
  created_by                 uuid not null references identity.identities (identity_id) on delete restrict,
  created_at                 timestamptz not null default now(),
  updated_at                 timestamptz not null default now(),
  check ((previous_secret_ciphertext is null) = (previous_secret_expires_at is null))
);
create index webhook_endpoints_product_org_idx
  on umbrella.webhook_endpoints (product_id, organization_id) where status = 'active';
create index webhook_endpoints_list_idx
  on umbrella.webhook_endpoints (product_id, created_at desc, endpoint_id desc);

-- One delivery per (endpoint, event): fan-out is idempotent under redelivered stream entries.
create table umbrella.webhook_deliveries (
  delivery_id      uuid primary key default uuidv7(),
  endpoint_id      uuid not null references umbrella.webhook_endpoints (endpoint_id) on delete restrict,
  event_id         uuid not null,
  event_type       text not null check (event_type ~ '^[a-z][a-z0-9_.]{2,127}$'),
  payload          jsonb not null check (jsonb_typeof(payload) = 'object'),
  status           umbrella.webhook_delivery_status not null default 'pending',
  attempts         integer not null default 0 check (attempts >= 0 and attempts <= 50),
  next_attempt_at  timestamptz not null default now(),
  lease_owner      text,
  lease_until      timestamptz,
  last_status_code integer check (last_status_code between 100 and 599),
  last_error_code  text check (last_error_code ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  delivered_at     timestamptz,
  created_at       timestamptz not null default now(),
  unique (endpoint_id, event_id),
  check (status <> 'leased' or (lease_owner is not null and lease_until is not null)),
  check (status <> 'delivered' or delivered_at is not null)
);
create index webhook_deliveries_due_idx
  on umbrella.webhook_deliveries (next_attempt_at, delivery_id) where status in ('pending', 'leased');
create index webhook_deliveries_endpoint_idx
  on umbrella.webhook_deliveries (endpoint_id, created_at desc, delivery_id desc);

-- Row-level security: operator console (control) and workers only; never the tenant role.
alter table umbrella.webhook_endpoints enable row level security;
alter table umbrella.webhook_endpoints force row level security;
alter table umbrella.webhook_deliveries enable row level security;
alter table umbrella.webhook_deliveries force row level security;

create policy webhook_endpoints_control on umbrella.webhook_endpoints
  to umbrella_control_svc using (true) with check (true);
create policy webhook_endpoints_worker on umbrella.webhook_endpoints
  for select to umbrella_worker_svc using (true);
create policy webhook_deliveries_control on umbrella.webhook_deliveries
  to umbrella_control_svc using (true) with check (true);
create policy webhook_deliveries_worker_select on umbrella.webhook_deliveries
  for select to umbrella_worker_svc using (true);
create policy webhook_deliveries_worker_insert on umbrella.webhook_deliveries
  for insert to umbrella_worker_svc with check (true);
create policy webhook_deliveries_worker_update on umbrella.webhook_deliveries
  for update to umbrella_worker_svc using (true) with check (true);

grant select, insert, update on umbrella.webhook_endpoints to umbrella_control_svc;
grant select, update on umbrella.webhook_deliveries to umbrella_control_svc;
grant select on umbrella.webhook_endpoints to umbrella_worker_svc;
grant select, insert, update on umbrella.webhook_deliveries to umbrella_worker_svc;

-- Outbox relay janitor: bounded pruning of published events and old dedupe records. Published
-- outbox rows are pruned by uuidv7 key range (primary key); dedupe records need a time index.
create index processed_events_processed_at_idx on umbrella.processed_events (processed_at);
grant delete on umbrella.outbox_events, umbrella.processed_events to umbrella_worker_svc;
-- Entitlement resolution (umbrella-api internal endpoint, control role) reads products/plans
-- (already granted) and subscriptions (control policy exists).
