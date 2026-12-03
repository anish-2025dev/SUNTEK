-- Sprint 4a: organization lifecycle versioning, pinned product UI manifests, agreement listing and
-- org-wide session revocation. Expand-only: new columns (constant defaults, no table rewrite on
-- PG 18), a new append-only table, indexes, policies and column-limited grants.

-- Organization suspend/reactivate with optimistic versioning (feature floor, B6).
alter table umbrella.organizations add column version bigint not null default 1 check (version > 0);
alter table umbrella.organizations add column status_reason_code text
  check (status_reason_code ~ '^[A-Z][A-Z0-9_]{2,63}$');
alter table umbrella.organizations add column status_changed_at timestamptz;

-- Product UI manifests pinned by operators (D20). Append-only: a new manifest is a new row, and the
-- product points at the active one.
create table umbrella.product_manifests (
  manifest_id     uuid primary key default uuidv7(),
  product_id      uuid not null references umbrella.products (product_id) on delete restrict,
  manifest        jsonb not null check (jsonb_typeof(manifest) = 'object'),
  manifest_sha256 bytea not null check (octet_length(manifest_sha256) = 32),
  created_by      uuid not null references identity.identities (identity_id) on delete restrict,
  created_at      timestamptz not null default now(),
  unique (product_id, manifest_sha256),
  unique (product_id, manifest_id)
);
create index product_manifests_list_idx
  on umbrella.product_manifests (product_id, created_at desc, manifest_id desc);
create or replace trigger product_manifests_immutable
  before update or delete on umbrella.product_manifests
  for each row execute function umbrella.reject_append_only_mutation();

alter table umbrella.products add column active_manifest_id uuid;
alter table umbrella.products add constraint products_active_manifest_fk
  foreign key (product_id, active_manifest_id)
  references umbrella.product_manifests (product_id, manifest_id) on delete restrict not valid;
alter table umbrella.products validate constraint products_active_manifest_fk;

-- Agreement metadata for the consoles (nullable: rows from earlier versions have none).
alter table umbrella.product_agreements add column content_type text
  check (content_type in ('text/markdown', 'application/pdf'));
alter table umbrella.product_agreements add column title text
  check (length(title) between 3 and 200);

-- Keyset listing of agreements per product.
create index product_agreements_list_idx
  on umbrella.product_agreements (product_id, created_at desc, agreement_id desc);

-- Org-wide session revocation on suspension (bounded keyset batches by sid).
create index sessions_org_active_idx
  on identity.sessions (organization_id, sid) where revoked_at is null and organization_id is not null;

-- Row-level security for manifests: global catalog data (not tenant-owned), readable by the shell
-- (tenant role) and the control plane; only the control plane writes.
alter table umbrella.product_manifests enable row level security;
alter table umbrella.product_manifests force row level security;
create policy product_manifests_control on umbrella.product_manifests
  to umbrella_control_svc using (true) with check (true);
create policy product_manifests_tenant on umbrella.product_manifests
  for select to umbrella_tenant_svc using (true);

grant select, insert on umbrella.product_manifests to umbrella_control_svc;
grant select on umbrella.product_manifests to umbrella_tenant_svc;

-- Suspension revokes the org's customer sessions from umbrella-api (control role). Column-limited:
-- the control plane can see which sessions exist for an org and mark them revoked, nothing else.
grant select (sid, organization_id, revoked_at) on identity.sessions to umbrella_control_svc;
grant update (revoked_at, revoke_reason, refresh_token_hash) on identity.sessions to umbrella_control_svc;

-- Staff shell (/v1/me): resolve the gateway assertion's opaque subject and session to a membership
-- without granting the tenant role anything in the identity schema. The view (owner's privileges,
-- security_barrier) exposes only live sessions of the organization in the transaction-local RLS
-- context, and only identifiers: no contact data, no token material.
create view umbrella.member_session_context with (security_barrier = true) as
  select s.sid, s.organization_id, s.membership_id, s.identity_id,
         i.issuer_subject, i.status as identity_status
    from identity.sessions s
    join identity.identities i on i.identity_id = s.identity_id
   where s.organization_id = nullif(current_setting('app.current_organization_id', true), '')::uuid
     and s.revoked_at is null
     and s.expires_at > now();
grant select on umbrella.member_session_context to umbrella_tenant_svc;
