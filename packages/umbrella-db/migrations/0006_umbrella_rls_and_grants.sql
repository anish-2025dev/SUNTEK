-- Zero-bypass RLS on the 15 tenant-owned Umbrella tables, role-scoped policies and least-privilege
-- grants (V4 §7, ADR 0004). Permissive policies OR together, so every policy names its role.

do $$
declare
  t text;
  tenant_tables text[] := array[
    'organizations', 'branches', 'organization_memberships', 'roles', 'role_permissions',
    'membership_roles', 'invites', 'subscriptions', 'organization_quota_counters',
    'subscription_history', 'agreement_acceptances', 'support_grants', 'telemetry_daily_rollups',
    'audit_events', 'idempotency_records'
  ];
begin
  foreach t in array tenant_tables loop
    execute format('alter table umbrella.%I enable row level security', t);
    execute format('alter table umbrella.%I force row level security', t);
    execute format(
      'create policy %I on umbrella.%I to umbrella_tenant_svc
         using (organization_id = nullif(current_setting(''app.current_organization_id'', true), '''')::uuid)
         with check (organization_id = nullif(current_setting(''app.current_organization_id'', true), '''')::uuid)',
      t || '_tenant', t);
  end loop;
end $$;

-- Control plane (operator console): cross-org visibility, commands limited by grants below.
create policy organizations_control on umbrella.organizations to umbrella_control_svc using (true) with check (true);
create policy branches_control on umbrella.branches to umbrella_control_svc using (true) with check (true);
create policy organization_memberships_control on umbrella.organization_memberships to umbrella_control_svc using (true) with check (true);
create policy roles_control on umbrella.roles to umbrella_control_svc using (true) with check (true);
create policy role_permissions_control on umbrella.role_permissions to umbrella_control_svc using (true) with check (true);
create policy membership_roles_control on umbrella.membership_roles to umbrella_control_svc using (true) with check (true);
create policy invites_control on umbrella.invites to umbrella_control_svc using (true) with check (true);
create policy subscriptions_control on umbrella.subscriptions to umbrella_control_svc using (true) with check (true);
create policy organization_quota_counters_control on umbrella.organization_quota_counters to umbrella_control_svc using (true) with check (true);
create policy subscription_history_control on umbrella.subscription_history to umbrella_control_svc using (true) with check (true);
create policy agreement_acceptances_control on umbrella.agreement_acceptances for select to umbrella_control_svc using (true);
create policy support_grants_control on umbrella.support_grants to umbrella_control_svc using (true) with check (true);
create policy telemetry_daily_rollups_control on umbrella.telemetry_daily_rollups for select to umbrella_control_svc using (true);
create policy audit_events_control on umbrella.audit_events to umbrella_control_svc using (true) with check (true);
create policy idempotency_records_control on umbrella.idempotency_records to umbrella_control_svc using (true) with check (true);

-- Auth service: pre-tenant lookups for login, org switch and invite acceptance (read-mostly).
create policy organizations_auth on umbrella.organizations for select to umbrella_auth_svc using (true);
create policy organization_memberships_auth on umbrella.organization_memberships for select to umbrella_auth_svc using (true);
create policy roles_auth on umbrella.roles for select to umbrella_auth_svc using (true);
create policy role_permissions_auth on umbrella.role_permissions for select to umbrella_auth_svc using (true);
create policy membership_roles_auth on umbrella.membership_roles for select to umbrella_auth_svc using (true);
create policy invites_auth_select on umbrella.invites for select to umbrella_auth_svc using (true);
create policy invites_auth_update on umbrella.invites for update to umbrella_auth_svc using (true) with check (true);
create policy audit_events_auth on umbrella.audit_events for insert to umbrella_auth_svc with check (true);

-- Workers: scheduled lifecycle transitions and outbox relay.
create policy subscriptions_worker_select on umbrella.subscriptions for select to umbrella_worker_svc using (true);
create policy subscriptions_worker_update on umbrella.subscriptions for update to umbrella_worker_svc using (true) with check (true);
create policy subscription_history_worker on umbrella.subscription_history for insert to umbrella_worker_svc with check (true);
create policy audit_events_worker on umbrella.audit_events for insert to umbrella_worker_svc with check (true);

-- Grants ------------------------------------------------------------------------------------------
grant execute on function umbrella.org_owner_lock_key(uuid)
  to umbrella_control_svc, umbrella_tenant_svc, umbrella_auth_svc, umbrella_worker_svc;

-- umbrella_control_svc
grant select, insert, update on
  umbrella.products, umbrella.product_plans, umbrella.telemetry_metric_catalog,
  umbrella.customers, umbrella.customer_groups, umbrella.legal_entities, umbrella.organizations,
  umbrella.branches, umbrella.roles, umbrella.membership_roles, umbrella.invites,
  umbrella.subscriptions, umbrella.organization_quota_counters, umbrella.support_grants,
  umbrella.product_agreements, umbrella.idempotency_records
  to umbrella_control_svc;
grant select, insert on
  umbrella.subscription_history, umbrella.legal_hold_history, umbrella.audit_events,
  umbrella.outbox_events, umbrella.permissions, umbrella.role_permissions
  to umbrella_control_svc;
grant select on
  umbrella.organization_memberships, umbrella.agreement_acceptances, umbrella.telemetry_daily_rollups
  to umbrella_control_svc;
grant select on identity.platform_admins, identity.platform_admin_sessions to umbrella_control_svc;
grant select, insert, update on identity.oauth_clients to umbrella_control_svc;

-- umbrella_tenant_svc (always inside withTenant; RLS-bound)
grant select on
  umbrella.products, umbrella.product_plans, umbrella.permissions, umbrella.product_agreements,
  umbrella.organizations, umbrella.branches, umbrella.organization_memberships, umbrella.roles,
  umbrella.role_permissions, umbrella.membership_roles, umbrella.invites, umbrella.subscriptions,
  umbrella.organization_quota_counters, umbrella.subscription_history, umbrella.telemetry_daily_rollups
  to umbrella_tenant_svc;
grant select, insert on umbrella.agreement_acceptances, umbrella.audit_events to umbrella_tenant_svc;
grant select, update on umbrella.support_grants to umbrella_tenant_svc;
grant select, insert, update on umbrella.idempotency_records to umbrella_tenant_svc;
grant insert on umbrella.outbox_events to umbrella_tenant_svc;

-- umbrella_auth_svc
grant select, insert, update on
  identity.identities, identity.platform_admin_sessions, identity.sessions, identity.otp_challenges
  to umbrella_auth_svc;
grant select on identity.platform_admins, identity.oauth_clients to umbrella_auth_svc;
grant select on
  umbrella.organizations, umbrella.organization_memberships, umbrella.roles, umbrella.role_permissions,
  umbrella.membership_roles, umbrella.products
  to umbrella_auth_svc;
grant select, update on umbrella.invites to umbrella_auth_svc;
grant insert on umbrella.audit_events to umbrella_auth_svc;

-- umbrella_worker_svc
grant select, update on umbrella.subscriptions, umbrella.outbox_events to umbrella_worker_svc;
grant select on umbrella.products, umbrella.product_plans to umbrella_worker_svc;
grant insert on umbrella.subscription_history, umbrella.audit_events to umbrella_worker_svc;
grant insert, select on umbrella.outbox_events, umbrella.processed_events to umbrella_worker_svc;
