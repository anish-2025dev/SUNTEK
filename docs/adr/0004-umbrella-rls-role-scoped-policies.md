# ADR 0004: Role-scoped RLS on 15 Umbrella tables

- Status: Accepted (2026-12-03, owner decision)

## Context

V4 §7 says tenant self-service routes run under `umbrella_tenant_svc` bound by forced RLS, while
control-plane work runs under separate least-privilege roles, but the DDL defines no policies.
Permissive policies on one table combine with OR across all policies that apply to a role.

## Decision

These tables get `ENABLE` + `FORCE ROW LEVEL SECURITY`: `organizations`, `branches`,
`organization_memberships`, `roles`, `role_permissions`, `membership_roles`, `invites`,
`subscriptions`, `organization_quota_counters`, `subscription_history`, `agreement_acceptances`,
`support_grants`, `telemetry_daily_rollups`, `audit_events`, `idempotency_records`.

Every policy names its role with `TO`:

- `umbrella_tenant_svc`: `organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid`
  for `USING` and `WITH CHECK`.
- `umbrella_control_svc`, `umbrella_auth_svc`, `umbrella_worker_svc`: a policy only on the tables and
  commands the role needs, combined with explicit table/column `GRANT`s.

No `app.rls_bypass` GUC exists; no runtime role has `BYPASSRLS`; tables are owned by the non-login
`umbrella_owner` role.

## Consequences

Tests assert, per table: FORCE RLS is on; the tenant role sees zero rows without context, with an
empty context and with another tenant's context; cross-tenant `INSERT`/`UPDATE` fail `WITH CHECK`.
