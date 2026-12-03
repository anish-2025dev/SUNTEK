# ADR 0011: Operator control APIs, pinned UI manifests, agreements and the staff shell API

- Status: Accepted (2026-12-03)

## Context

Sprint 4 adds the operator console and the staff workspace shell (V4 §4, §5, §9; plan
`docs/plans/sprint-4-consoles-shell.md`). The control plane needs subscription maintenance,
organization suspension, product UI manifests and versioned agreements; the shell needs one API that
says which products a member may open and which agreements block them. The shell must keep working
when a product is down, and agreement acceptance is a legally meaningful act.

## Decision

1. **Pinned manifests (D20):** a first-party product's CI produces a strict manifest
   (`@suntek/contracts` `productUiManifest`: same-origin `basePath = /{productKey}/`, relative `.js`
   entry, `sha384` SRI). Operators upload it (append-only `product_manifests`, unique per canonical
   JSON SHA-256) and activate it with `expectedVersion`. The shell never fetches manifests from a
   product at runtime, so a product outage cannot break the shell.
2. **Agreements:** bytes (markdown or PDF, ≤ 640 KiB decoded, base64 in JSON so gateway body binding
   and validation stay uniform) are written to `IObjectStore` under a content-addressed key **before**
   the database transaction; storage failures are 503 and leave no rows. Versions are allocated under
   a per-key advisory lock; publish retires the previous version atomically (one published version
   per key, enforced by a unique index) and emits `agreement.published.v1`. Served bytes are always
   re-verified against the recorded SHA-256.
3. **Agreement gate (B4/B5):** every published agreement of a product must be accepted by the
   organization. Until then leases carry `agreement_pending: true` and access is capped at `read`
   (`AGREEMENT_PENDING`). Only an owner in an MFA session (`amr` contains `otp`, forwarded by the
   gateway as the assertion claim `mfa`) can accept, bound to the exact SHA-256 shown. Acceptance is
   naturally idempotent (unique per organization and agreement).
4. **Organization suspension (B6):** active ↔ suspended with `expectedVersion`. Suspension revokes
   the organization's sessions in the same transaction and writes durable `sessions_revoked` events;
   the outbox relay re-applies `revoked:sid:*` before acknowledging. Leases carry `org_active` and
   access becomes `none` (`ORGANIZATION_SUSPENDED`). Identity already refuses sign-in, switch and
   refresh for inactive organizations.
5. **Maintenance:** per-subscription `maintenance_mode` (versioned, audited, outbox) alongside
   product-wide maintenance; guards answer 503 `MAINTENANCE_MODE` with `Retry-After`.
6. **Staff shell API (`/v1/me/*`):** reached only through the gateway (shell audience). The member
   guard trusts only the assertion (subject, sid, organization, membership version, `mfa`) and
   re-checks under the tenant role with RLS: live session, active identity and membership at the same
   version, active organization. The tenant role reads sessions only through
   `umbrella.member_session_context`, a `security_barrier` view that exposes identifiers of live
   sessions of the current RLS organization; it still has no privilege on the identity schema.
7. **Row locks:** parent rows that the same transaction already references through an FK are locked
   `FOR NO KEY UPDATE`, never `FOR UPDATE` (deadlock found by the parallel-suspension test).

## Consequences

- The shell renders from one call (`GET /v1/me/workspace`) whose access values use the same rules
  as leases, so the shell and the products agree.
- Agreement storage is a hard dependency of agreement upload, publish and read (fail closed 503);
  nothing else depends on it.
- Orphaned objects can exist after a failed insert; they are content-addressed and harmless, and a
  janitor can list them later.
- Rollback: everything is additive. Removing the `/v1/me/` gateway route takes the shell offline
  without affecting the console or the products.
