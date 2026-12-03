-- Sprint 0 baseline: schemas and default privilege lockdown (V4 §6–7, ADR 0003/0004).
-- Runs as umbrella_owner (database owner). Runtime roles own nothing.

revoke create on schema public from public;
revoke all on schema public from public;
grant usage on schema public to umbrella_control_svc, umbrella_tenant_svc, umbrella_auth_svc, umbrella_worker_svc;

create schema umbrella authorization umbrella_owner;
create schema identity authorization umbrella_owner;

revoke all on schema umbrella from public;
revoke all on schema identity from public;

grant usage on schema umbrella to umbrella_control_svc, umbrella_tenant_svc, umbrella_auth_svc, umbrella_worker_svc;
grant usage on schema identity to umbrella_auth_svc, umbrella_control_svc;

-- Objects created later by umbrella_owner are never implicitly granted to PUBLIC.
alter default privileges for role umbrella_owner revoke all on tables from public;
alter default privileges for role umbrella_owner revoke all on sequences from public;
alter default privileges for role umbrella_owner revoke execute on functions from public;
