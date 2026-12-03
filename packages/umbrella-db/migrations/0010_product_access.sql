-- Sprint 5.0: product access catalogs (product-scoped RBAC owned by umbrella, V4 §4), tenant member
-- and branch administration, phone-provisioned members. Expand-only: new table, nullable columns or
-- columns with constant defaults (no table rewrite on PG 18), triggers, narrow functions and grants.

-- 1. Product access catalogs: permission keys and system role templates a product declares, pinned by
--    an operator. Append-only like UI manifests; the product points at the active one.
create table umbrella.product_access_catalogs (
  catalog_id     uuid primary key default uuidv7(),
  product_id     uuid not null references umbrella.products (product_id) on delete restrict,
  catalog        jsonb not null check (jsonb_typeof(catalog) = 'object'),
  catalog_sha256 bytea not null check (octet_length(catalog_sha256) = 32),
  created_by     uuid not null references identity.identities (identity_id) on delete restrict,
  created_at     timestamptz not null default now(),
  unique (product_id, catalog_sha256),
  unique (product_id, catalog_id)
);
create index product_access_catalogs_list_idx
  on umbrella.product_access_catalogs (product_id, created_at desc, catalog_id desc);
create or replace trigger product_access_catalogs_immutable
  before update or delete on umbrella.product_access_catalogs
  for each row execute function umbrella.reject_append_only_mutation();

alter table umbrella.products add column active_access_catalog_id uuid;
alter table umbrella.products add constraint products_active_access_catalog_fk
  foreign key (product_id, active_access_catalog_id)
  references umbrella.product_access_catalogs (product_id, catalog_id) on delete restrict not valid;
alter table umbrella.products validate constraint products_active_access_catalog_fk;

-- Permission keys belong to a product (`<productKey>:<key>`); owner-only keys are never grantable to
-- a role a non-owner can hold.
alter table umbrella.permissions add column product_id uuid references umbrella.products (product_id) on delete restrict;
alter table umbrella.permissions add column owner_only boolean not null default false;
create index permissions_product_idx on umbrella.permissions (product_id) where product_id is not null;

-- System roles materialized from a catalog. `mfa_required` roles force TOTP sign-in (Q-8);
-- `owner_only` roles can only be granted to owners. Retired roles keep history but grant nothing.
alter table umbrella.roles add column mfa_required boolean not null default false;
alter table umbrella.roles add column owner_only boolean not null default false;
alter table umbrella.roles add column catalog_id uuid;
alter table umbrella.roles add column retired_at timestamptz;

-- 2. Organization admins: run the organization (branches, members, product roles) but cannot touch
--    owners or other admins, or grant owner-only roles.
alter table umbrella.organization_memberships add column is_admin boolean not null default false;

-- Members provisioned by phone (employee self-service) start `invited` and become `active` at their
-- first OTP sign-in, which proves possession of the phone.
alter table umbrella.organization_memberships add column invited_by uuid
  references identity.identities (identity_id) on delete restrict;
alter table umbrella.organization_memberships add column updated_at timestamptz;
-- Org-local label an admin gives a member (encrypted; AAD = membership id). Never global identity data.
alter table umbrella.organization_memberships add column display_name_ciphertext bytea;

-- 3. Branch versioning for optimistic concurrency and ordered branch events.
alter table umbrella.branches add column version bigint not null default 1 check (version > 0);
alter table umbrella.branches add column updated_at timestamptz;

create index membership_roles_product_member_idx
  on umbrella.membership_roles (organization_id, product_id, membership_id);
create index organization_memberships_keyset_idx
  on umbrella.organization_memberships (organization_id, created_at, membership_id);
create index branches_keyset_idx on umbrella.branches (organization_id, created_at, branch_id);

-- 4. `membership_version` changes whenever what a member may do changes, enforced in the database so
--    no code path can forget: products cache access by version (plan A3).
create or replace function umbrella.bump_membership_version() returns trigger
language plpgsql as $$
begin
  if new.membership_version = old.membership_version
     and (new.status is distinct from old.status
          or new.is_owner is distinct from old.is_owner
          or new.is_admin is distinct from old.is_admin) then
    new.membership_version := old.membership_version + 1;
  end if;
  new.updated_at := now();
  return new;
end $$;

create or replace trigger organization_memberships_bump_version
  before update on umbrella.organization_memberships
  for each row execute function umbrella.bump_membership_version();

create or replace function umbrella.bump_membership_version_on_role_change() returns trigger
language plpgsql as $$
declare
  r umbrella.membership_roles;
begin
  if tg_op = 'DELETE' then r := old; else r := new; end if;
  update umbrella.organization_memberships
     set membership_version = membership_version + 1
   where organization_id = r.organization_id and membership_id = r.membership_id;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;

create or replace trigger membership_roles_bump_version
  after insert or update or delete on umbrella.membership_roles
  for each row execute function umbrella.bump_membership_version_on_role_change();

-- 5. Phone-provisioned identities. The tenant role never writes the identity schema directly: this
--    function (owner's privileges, fixed search_path) inserts an identity with an encrypted phone and
--    its lookup hash, or returns the existing identity for that phone. It reveals nothing else.
create or replace function umbrella.provision_phone_identity(
  p_identity_id uuid, p_issuer_subject text, p_phone_ciphertext bytea, p_phone_lookup_hash bytea
) returns uuid
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  found uuid;
begin
  if p_phone_lookup_hash is null or octet_length(p_phone_lookup_hash) <> 32
     or p_phone_ciphertext is null then
    raise exception 'invalid phone identity' using errcode = 'check_violation';
  end if;
  insert into identity.identities (identity_id, issuer_subject, phone_ciphertext, phone_lookup_hash)
  values (p_identity_id, p_issuer_subject, p_phone_ciphertext, p_phone_lookup_hash)
  on conflict (phone_lookup_hash) do nothing
  returning identity_id into found;
  if found is null then
    select identity_id into found from identity.identities where phone_lookup_hash = p_phone_lookup_hash;
  end if;
  return found;
end $$;
revoke all on function umbrella.provision_phone_identity(uuid, text, bytea, bytea) from public;
grant execute on function umbrella.provision_phone_identity(uuid, text, bytea, bytea) to umbrella_tenant_svc;

-- Revokes every live session of one member of the organization in the transaction-local RLS
-- context (removal or suspension of a member). Returns the revoked sids for the revocation fast path.
create or replace function umbrella.revoke_member_sessions(p_membership_id uuid, p_reason text)
returns setof uuid
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  org uuid := nullif(current_setting('app.current_organization_id', true), '')::uuid;
begin
  if org is null then
    raise exception 'tenant context required' using errcode = 'insufficient_privilege';
  end if;
  if p_reason !~ '^[a-z][a-z0-9_]{2,63}$' then
    raise exception 'invalid revoke reason' using errcode = 'check_violation';
  end if;
  return query
    update identity.sessions
       set revoked_at = now(), revoke_reason = p_reason, refresh_token_hash = null
     where organization_id = org and membership_id = p_membership_id and revoked_at is null
    returning sid;
end $$;
revoke all on function umbrella.revoke_member_sessions(uuid, text) from public;
grant execute on function umbrella.revoke_member_sessions(uuid, text) to umbrella_tenant_svc;

-- Member directory for tenant admins: the current organization's members with encrypted contact
-- fields only (decrypted and masked by umbrella-api). Owner's privileges, security_barrier, scoped
-- to the transaction-local tenant context; the tenant role gets nothing else from `identity`.
create view umbrella.member_directory with (security_barrier = true) as
  select m.membership_id, m.organization_id, m.identity_id,
         i.email_ciphertext, i.phone_ciphertext, (i.phone_verified_at is not null) as phone_verified,
         (i.password_hash is not null) as has_password
    from umbrella.organization_memberships m
    join identity.identities i on i.identity_id = m.identity_id
   where m.organization_id = nullif(current_setting('app.current_organization_id', true), '')::uuid;
grant select on umbrella.member_directory to umbrella_tenant_svc;
-- The view runs with its owner's privileges and memberships FORCE RLS, so the owner needs a
-- read policy bound to the same transaction-local tenant context (never wider).
do $$
begin
  execute format(
    'create policy organization_memberships_directory on umbrella.organization_memberships
       for select to %I
       using (organization_id = nullif(current_setting(''app.current_organization_id'', true), '''')::uuid)',
    current_user);
end $$;

-- 6. Row-level security and grants.
alter table umbrella.product_access_catalogs enable row level security;
alter table umbrella.product_access_catalogs force row level security;
create policy product_access_catalogs_control on umbrella.product_access_catalogs
  to umbrella_control_svc using (true) with check (true);
grant select, insert on umbrella.product_access_catalogs to umbrella_control_svc;

-- Control plane materializes catalog permissions and system roles in subscribed orgs.
grant update (description, owner_only) on umbrella.permissions to umbrella_control_svc;
grant update (display_name, mfa_required, owner_only, catalog_id, retired_at) on umbrella.roles
  to umbrella_control_svc;
grant delete on umbrella.role_permissions to umbrella_control_svc;

-- Tenant administration (always inside withTenant; RLS-bound to the current organization).
grant insert on umbrella.branches to umbrella_tenant_svc;
grant update (display_name, status, address_ciphertext, version, updated_at) on umbrella.branches
  to umbrella_tenant_svc;
grant insert on umbrella.organization_memberships to umbrella_tenant_svc;
grant update (status, is_admin, membership_version, updated_at, display_name_ciphertext)
  on umbrella.organization_memberships to umbrella_tenant_svc;
grant insert, delete on umbrella.membership_roles to umbrella_tenant_svc;
-- Owners and admins set the organization's employee sign-in code (phone OTP needs it).
grant update (login_code) on umbrella.organizations to umbrella_tenant_svc;
grant update (membership_version, updated_at) on umbrella.organization_memberships to umbrella_control_svc;
grant update (updated_at) on umbrella.organization_memberships to umbrella_auth_svc;
