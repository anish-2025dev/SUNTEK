# ADR 0005: Patient authentication owned by HealthOS

- Status: Accepted (2026-12-03, owner decision)

## Context

V4 lists `patient_portal` as an Umbrella OAuth client kind but also says patient accounts live only in
`opr_db` and Umbrella never stores patient names.

## Decision

`patient_portal` is removed from `identity.oauth_clients.client_kind`. HealthOS runs its own patient
authentication (issuer, client, cookie, audience) in `opr_db` and checks its subscription entitlement
through `@suntek/entitlement-guard`. Caddy never makes authorization decisions.

## Consequences

Umbrella holds no patient identity or contact data.
