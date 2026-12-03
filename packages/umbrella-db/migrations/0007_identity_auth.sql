-- Sprint 2: identity platform tables (expand-only; plan in docs/plans/sprint-2-identity-gateway.md).
-- New tables + nullable columns only, so the running Sprint 1 API is unaffected.

-- Organization members acting for themselves (login, MFA, invite acceptance) are audited as 'member'.
alter type umbrella.actor_kind add value if not exists 'member';

-- Customer sessions: MFA level and parent (SSO) session. Org-scoped sessions are children of the
-- identity-level session; revoking the parent revokes every child.
alter table identity.sessions add column mfa_verified_at timestamptz;
alter table identity.sessions add column parent_sid uuid references identity.sessions (sid) on delete restrict;
alter table identity.sessions add column client_id text;
create index sessions_parent_idx on identity.sessions (parent_sid) where parent_sid is not null;

-- TOTP replay guard for operators.
alter table identity.platform_admins add column mfa_last_used_step bigint check (mfa_last_used_step is null or mfa_last_used_step >= 0);

-- Employee sign-in code (company code). Global, case-insensitive, set by the control plane.
-- Pre-production table (no live rows yet), so a plain unique index is safe here; later index changes
-- on populated tables use CREATE INDEX CONCURRENTLY in a non-transactional migration.
alter table umbrella.organizations add column login_code text check (login_code is null or login_code ~ '^[A-Z0-9]{4,12}$');
create unique index organizations_login_code_uq on umbrella.organizations (login_code) where login_code is not null;

-- TOTP factor for customer identities (operators keep theirs on platform_admins).
create table identity.totp_factors (
  identity_id       uuid primary key references identity.identities (identity_id) on delete restrict,
  secret_ciphertext bytea not null,
  confirmed_at      timestamptz,
  last_used_step    bigint check (last_used_step is null or last_used_step >= 0),
  created_at        timestamptz not null default now()
);

create table identity.recovery_codes (
  recovery_code_id uuid primary key default uuidv7(),
  identity_id      uuid not null references identity.identities (identity_id) on delete restrict,
  code_hash        bytea not null unique check (octet_length(code_hash) = 32),
  used_at          timestamptz,
  created_at       timestamptz not null default now()
);
create index recovery_codes_identity_idx on identity.recovery_codes (identity_id) where used_at is null;

-- Lets operator MFA challenges reference (admin, identity) together so they can never disagree.
alter table identity.platform_admins add constraint platform_admins_admin_identity_uq unique (admin_id, identity_id);

-- Password → MFA bridge. The id travels only in response/request bodies.
create table identity.mfa_challenges (
  challenge_id  uuid primary key default uuidv7(),
  identity_id   uuid not null references identity.identities (identity_id) on delete restrict,
  admin_id      uuid references identity.platform_admins (admin_id) on delete restrict,
  purpose       text not null check (purpose in ('operator_login', 'customer_login', 'enroll_required')),
  attempts      smallint not null default 0 check (attempts between 0 and 5),
  expires_at    timestamptz not null,
  consumed_at   timestamptz,
  created_at    timestamptz not null default now(),
  check (expires_at > created_at),
  check (expires_at <= created_at + interval '10 minutes'),
  check ((purpose = 'operator_login') = (admin_id is not null)),
  foreign key (admin_id, identity_id) references identity.platform_admins (admin_id, identity_id) on delete restrict
);
create index mfa_challenges_expiry_idx on identity.mfa_challenges (expires_at);

-- Refresh rotation ledger (V4 §8). One row per rotation; the 5 s idempotent replay returns the
-- encrypted successor for the same (old_hash, client_op_id). Append-only.
create table identity.refresh_rotations (
  rotation_id          uuid primary key default uuidv7(),
  session_kind         text not null check (session_kind in ('customer', 'operator')),
  sid                  uuid not null,
  token_family_id      uuid not null,
  old_hash             bytea not null check (octet_length(old_hash) = 32),
  client_op_id         text not null check (client_op_id ~ '^[A-Za-z0-9_-]{8,128}$'),
  successor_ciphertext bytea not null,
  created_at           timestamptz not null default now(),
  unique (old_hash, client_op_id)
);
create index refresh_rotations_old_hash_idx on identity.refresh_rotations (old_hash, created_at desc);
create index refresh_rotations_created_idx on identity.refresh_rotations (created_at);

-- Operator sessions need the previous hash to detect reuse after rotation.
create table identity.consumed_refresh_tokens (
  token_hash      bytea primary key check (octet_length(token_hash) = 32),
  session_kind    text not null check (session_kind in ('customer', 'operator')),
  sid             uuid not null,
  token_family_id uuid not null,
  consumed_at     timestamptz not null default now()
);
create index consumed_refresh_tokens_consumed_idx on identity.consumed_refresh_tokens (consumed_at);

-- OIDC authorization codes (single use, 60 s, PKCE S256 only).
create table identity.authorization_codes (
  code_hash      bytea primary key check (octet_length(code_hash) = 32),
  client_id      text not null references identity.oauth_clients (client_id) on delete restrict,
  identity_id    uuid not null references identity.identities (identity_id) on delete restrict,
  parent_sid     uuid not null references identity.sessions (sid) on delete restrict,
  organization_id uuid,
  redirect_uri   text not null,
  code_challenge text not null check (code_challenge ~ '^[A-Za-z0-9_-]{43}$'),
  nonce          text check (nonce is null or length(nonce) between 8 and 256),
  scope          text not null,
  expires_at     timestamptz not null,
  consumed_at    timestamptz,
  created_at     timestamptz not null default now(),
  check (expires_at > created_at and expires_at <= created_at + interval '2 minutes')
);
create index authorization_codes_expiry_idx on identity.authorization_codes (expires_at);

-- Append-only guards on the ledgers.
create or replace function identity.forbid_mutation() returns trigger language plpgsql as $$
begin
  raise exception '% is append-only', tg_table_name using errcode = '55000';
end $$;
create or replace trigger refresh_rotations_append_only
  before update or delete on identity.refresh_rotations
  for each row execute function identity.forbid_mutation();
create or replace trigger consumed_refresh_tokens_append_only
  before update or delete on identity.consumed_refresh_tokens
  for each row execute function identity.forbid_mutation();
revoke execute on function identity.forbid_mutation() from public;

-- Invite acceptance creates memberships (auth service, pre-tenant).
create policy organization_memberships_auth_insert on umbrella.organization_memberships
  for insert to umbrella_auth_svc with check (true);
create policy organization_memberships_auth_update on umbrella.organization_memberships
  for update to umbrella_auth_svc using (true) with check (true);

-- Grants (least privilege).
grant select, insert, update on identity.totp_factors, identity.mfa_challenges, identity.authorization_codes
  to umbrella_auth_svc;
grant select, insert, update on identity.recovery_codes to umbrella_auth_svc;
grant select, insert on identity.refresh_rotations, identity.consumed_refresh_tokens to umbrella_auth_svc;
grant update (mfa_last_used_step) on identity.platform_admins to umbrella_auth_svc;
grant insert, update (status, membership_version) on umbrella.organization_memberships to umbrella_auth_svc;
grant update (login_code) on umbrella.organizations to umbrella_control_svc;
grant insert on umbrella.outbox_events to umbrella_auth_svc;
