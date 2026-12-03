# ADR 0003: Identity in an `identity` schema inside `umbrella_db`

- Status: Accepted (2026-12-03, owner decision)

## Context

V4's topology diagram shows `umbrella_db + id_db`, while V4 §6 DDL creates identity tables inside
`umbrella_db`.

## Decision

`identities`, `platform_admins`, `platform_admin_sessions`, `sessions`, `otp_challenges` and
`oauth_clients` live in schema `identity` of `umbrella_db`. Only `umbrella_auth_svc` may write them;
other roles get column-limited `SELECT` where needed. Org-scoped `invites` stay in schema `umbrella`
because they are tenant-owned and RLS-protected.

## Consequences

Foreign keys between `umbrella` and `identity` are allowed (same database, same plane). Moving identity
to its own database later is an expand-and-contract migration that replaces those FKs with
application-level checks.
