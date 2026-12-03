-- Identity schema (V4 §6 part 1, ADR 0003). Global human subjects and operator auth.
-- No standing organization rights live here.

create table identity.identities (
  identity_id           uuid primary key default gen_random_uuid(),
  issuer_subject        text not null unique check (issuer_subject ~ '^[A-Za-z0-9_-]{16,64}$'),
  email_ciphertext      bytea,
  email_lookup_hash     bytea unique check (email_lookup_hash is null or octet_length(email_lookup_hash) = 32),
  email_verified_at     timestamptz,
  phone_ciphertext      bytea,
  phone_lookup_hash     bytea unique check (phone_lookup_hash is null or octet_length(phone_lookup_hash) = 32),
  phone_verified_at     timestamptz,
  display_name_ciphertext bytea,
  password_hash         text,
  failed_login_count    smallint not null default 0 check (failed_login_count >= 0),
  locked_until          timestamptz,
  status                text not null default 'active' check (status in ('active', 'locked', 'disabled')),
  mfa_level             smallint not null default 0 check (mfa_level between 0 and 3),
  created_at            timestamptz not null default now()
);

create table identity.platform_admins (
  admin_id              uuid primary key default gen_random_uuid(),
  identity_id           uuid not null unique references identity.identities (identity_id) on delete restrict,
  admin_role            text not null check (admin_role in ('super_admin', 'billing_ops', 'support_ops', 'auditor')),
  mfa_secret_ciphertext bytea not null,
  status                text not null default 'active' check (status in ('active', 'suspended', 'disabled')),
  created_at            timestamptz not null default now()
);

-- Operator console sessions are separate from customer sessions (V4 defect #4).
create table identity.platform_admin_sessions (
  sid                   uuid primary key default uuidv7(),
  admin_id              uuid not null references identity.platform_admins (admin_id) on delete restrict,
  token_family_id       uuid not null,
  refresh_token_hash    bytea unique check (refresh_token_hash is null or octet_length(refresh_token_hash) = 32),
  mfa_verified_at       timestamptz,
  created_at            timestamptz not null default now(),
  rotated_at            timestamptz,
  expires_at            timestamptz not null,
  revoked_at            timestamptz,
  revoke_reason         text,
  last_seen_at          timestamptz,
  ip_hash               bytea,
  user_agent_hash       bytea,
  check (expires_at > created_at)
);
create index platform_admin_sessions_active_idx
  on identity.platform_admin_sessions (admin_id, expires_at) where revoked_at is null;

create table identity.otp_challenges (
  challenge_id          uuid primary key default uuidv7(),
  identity_id           uuid references identity.identities (identity_id) on delete restrict,
  destination_lookup_hash bytea not null check (octet_length(destination_lookup_hash) = 32),
  code_hash             bytea not null check (octet_length(code_hash) = 32),
  purpose               text not null check (purpose in ('login', 'step_up', 'phone_verify', 'recovery')),
  attempts              smallint not null default 0 check (attempts between 0 and 10),
  max_attempts          smallint not null default 5 check (max_attempts between 1 and 10),
  expires_at            timestamptz not null,
  consumed_at           timestamptz,
  created_at            timestamptz not null default now(),
  check (attempts <= max_attempts),
  check (expires_at > created_at)
);
create index otp_pending_idx
  on identity.otp_challenges (destination_lookup_hash, purpose, created_at desc) where consumed_at is null;
