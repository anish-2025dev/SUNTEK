-- __SHORT__ plane core. Runs as `__short___owner`, which owns every object; runtime roles
-- (`__short___app` for the API, `__short___worker` for the worker) are LOGIN NOSUPERUSER NOBYPASSRLS and own nothing.
-- Every tenant-owned table is ENABLE + FORCE ROW LEVEL SECURITY bound to the transaction-local
-- `app.current_organization_id`; a missing setting matches no row (fail closed). There is no bypass.

create schema __short__;
revoke all on schema __short__ from public;
grant usage on schema __short__ to __short___app, __short___worker;

-- Shared trigger: append-only tables reject UPDATE and DELETE.
create or replace function __short__.reject_append_only_mutation() returns trigger
language plpgsql as $$
begin
  raise exception '% is append-only', tg_table_name using errcode = 'insufficient_privilege';
end $$;

-- Tenant context helper used by every policy: NULL when unset or empty, so `= NULL` matches nothing.
create or replace function __short__.current_org() returns uuid
language sql stable parallel safe as $$
  select nullif(current_setting('app.current_organization_id', true), '')::uuid
$$;
grant execute on function __short__.current_org() to __short___app, __short___worker;

-- 1. Branch projection (plan A6): Umbrella owns branches; __SHORT__ keeps identifiers and status only, so __SHORT__
--    tables can reference a branch without a cross-database foreign key. Out-of-order events are ignored
--    by version.
create table __short__.branch_refs (
  organization_id uuid not null,
  branch_id       uuid not null,
  branch_key      text not null check (branch_key ~ '^[a-z][a-z0-9-]{1,47}$'),
  status          text not null check (status in ('active', 'inactive', 'closed')),
  version         bigint not null check (version > 0),
  changed_at      timestamptz not null,
  synced_at       timestamptz not null default now(),
  primary key (organization_id, branch_id)
);

-- 2. Consumer inbox (V4 §10): at most once per (consumer, event). Not tenant data: identifiers only.
create table __short__.processed_events (
  consumer_name text not null check (consumer_name ~ '^[a-z][a-z0-9_.-]{2,63}$'),
  event_id      uuid not null,
  processed_at  timestamptz not null default now(),
  primary key (consumer_name, event_id)
);
create index processed_events_age_idx on __short__.processed_events (processed_at);

-- 3. Audit trail (append-only, uuidv7 for index locality). Actor and target are opaque identifiers;
--    `details` never holds PII (enforced in code by the contracts redaction list).
create table __short__.audit_events (
  audit_id        uuid primary key default uuidv7(),
  organization_id uuid not null,
  actor_membership_id uuid,
  action          text not null check (action ~ '^[a-z][a-z0-9_.]{2,63}$'),
  target_type     text not null check (target_type ~ '^[a-z][a-z0-9_]{1,47}$'),
  target_id       text not null check (length(target_id) between 1 and 128),
  request_id      text check (length(request_id) <= 128),
  details         jsonb not null default '{}'::jsonb check (jsonb_typeof(details) = 'object'),
  created_at      timestamptz not null default now()
);
create index audit_events_org_keyset_idx on __short__.audit_events (organization_id, created_at desc, audit_id desc);
create trigger audit_events_append_only
  before update or delete on __short__.audit_events
  for each row execute function __short__.reject_append_only_mutation();

-- 4. Row-level security.
alter table __short__.branch_refs enable row level security;
alter table __short__.branch_refs force row level security;
create policy branch_refs_tenant on __short__.branch_refs
  using (organization_id = __short__.current_org())
  with check (organization_id = __short__.current_org());

alter table __short__.audit_events enable row level security;
alter table __short__.audit_events force row level security;
create policy audit_events_tenant on __short__.audit_events
  using (organization_id = __short__.current_org())
  with check (organization_id = __short__.current_org());

-- 5. Grants (least privilege). The API reads the projection; only the worker maintains it.
grant select on __short__.branch_refs to __short___app;
grant select, insert, update on __short__.branch_refs to __short___worker;
grant select, insert on __short__.audit_events to __short___app, __short___worker;
grant select, insert, delete on __short__.processed_events to __short___worker;
