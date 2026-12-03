# V4 Master Architecture — complete digest and traceability register

> Source: [`SUNTEK_UMBRELLA_MASTER_ARCHITECTURE_V4.pdf`](SUNTEK_UMBRELLA_MASTER_ARCHITECTURE_V4.pdf)
> (19 pages, dated 2026-12-03, "Verified Master Architecture v4.0, canonical baseline").
> This file restates **every section** of the PDF in text form so that humans and AI agents can work
> without re-reading the PDF, then records **where the implementation deliberately differs** and why.
> If this digest and the PDF ever disagree, the PDF wins unless §15 (deviation register) or an ADR
> says otherwise. Update §15/§16 in the same PR as any change that touches a V4 rule.

Related: [`../PROJECT_CONTEXT.md`](../PROJECT_CONTEXT.md) (decisions, status, how to resume),
[`../roadmap.md`](../roadmap.md) (stages), [`../adr/README.md`](../adr/README.md) (departures),
[`../../CLAUDE.md`](../../CLAUDE.md) (engineering rules).

---

## Part I — Corrections and invariants

### §1 Defects in the earlier v3.0/v3.1 drafts that V4 fixes

| #   | v3 defect                                                                | V4 correction                                                                                                            |
| --- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| 1   | Ed25519/EdDSA keys "in OCI Vault / Azure Key Vault"                      | Neither managed vault supports Ed25519. Standardise on **ECDSA P-256 (ES256)** for OIDC JWKS and gateway assertions.     |
| 2   | `UNIQUE(customer_id, customer_id)` (SQLSTATE 42701)                      | Removed (customer_id is the PK).                                                                                         |
| 3   | Trigger re-created twice, `pgcrypto`, `COALESCE(NEW, OLD)` on DELETE     | Single-pass DDL with `CREATE OR REPLACE TRIGGER`; no pgcrypto; PG 18 `uuidv7()` on append/event/session tables.          |
| 4   | Missing DDL: quota counters, platform admins, billing accounts           | Added `organization_quota_counters`, `platform_admins` (+ sessions), `billing_accounts`.                                 |
| 5   | Outbox relay used the UUID `event_id` as the Redis Stream ID             | `XADD stream:umbrella-events * event_id <uuid> …`, dedupe in `processed_events`, max attempts → `dead`, fenced lease.    |
| 6   | Per-request refresh `op_id` without a browser lock                       | Web Locks (`navigator.locks`) + `BroadcastChannel` single flight + 5 s server idempotency on `(old_hash, client_op_id)`. |
| 7   | Sessions bound to one `product_id`                                       | Sessions scoped to `(identity_id, organization_id, membership_id)`; per-product audience access JWTs minted from it.     |
| 8   | `one_active_owner_per_org` unique index (max one owner)                  | Multiple active owners; a trigger guarantees **at least one** remains.                                                   |
| 9   | Telemetry Zod schema hard-coded product and metric enums                 | `.strict()` structural schema; `(product_id, metric_key)` looked up in `telemetry_metric_catalog` at runtime.            |
| 10  | `app.rls_bypass` removed without defining cross-org roles; OCI S3 quirks | Zero-bypass product RLS (`suntek_app`), separate least-privilege Umbrella roles, documented OCI S3 caveats.              |

### §2 Non-negotiable invariants

1. **Umbrella-first control plane** — one operator plane owns catalog, plans, customer hierarchy,
   subscriptions, immutable agreements, maintenance flags, approved support grants and non-personal
   telemetry rollups.
2. **One organization, many independent products** — each `(organization_id, product_id)` has its own
   state, plan, quota counters, agreement acceptance and version counter.
3. **Blast-radius isolation** — each product has its own PostgreSQL database, non-superuser
   credentials, migration history, API pool, workers, Redis ACL namespace and bucket/prefix. Umbrella
   never queries product databases (no joins, no cross-DB FKs). Colocated pilots give logical, not
   kernel-level, isolation.
4. **Zero-bypass RLS** — `ENABLE + FORCE ROW LEVEL SECURITY`, policy
   `organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid`, set
   with transaction-local `set_config(…, true)`; no `app.rls_bypass`, no `BYPASSRLS` runtime role.
5. **Cryptographic gateway → product trust** — mTLS + short-lived ES256 assertions bound to `aud`,
   `jti` replay cache, method, path and body SHA-256; raw `X-Auth-*` headers rejected.
   (V4 says ≤ 60 s here and ≤ 30 s in §8; owner decision 3 fixes **30 s**.)
6. **Zero-stale-write entitlements** — L1 (15–30 s) and L2 Redis snapshots invalidated via durable
   outbox → Redis Streams (`ent:invalidate` Pub/Sub is only a hint). When freshness expires, safe GETs
   may degrade within a short grace cap; **all mutations and worker commits fail closed**.
7. **Privacy** — Umbrella never stores salaries, patient names, clinical notes, Aadhaar/PAN or raw
   billing webhook payloads. Telemetry accepts only allow-listed finite non-negative integers. Legal
   hold blocks purge unconditionally (fail closed when hold status is unknown).

---

## Part II — High-level design

### §3 Topology and customer hierarchy

```
Clients: Operator console (console.suntek.app) | Unified customer shell (app.suntek.app) | Standalone/mobile (OIDC+PKCE)
   ↓ HTTPS
Edge: Caddy (TLS 1.3, HSTS, header sanitisation) → BFF / API gateway
   - validates ES256 JWT (cached JWKS + sid check in Redis/DB) and the selected org membership
   - evaluates L1/L2 entitlement snapshot; mints mTLS + ES256 X-Service-Assertion
   ↓ mTLS + signed context
Umbrella & Identity (umbrella_db [+ identity])  |  Suntek-HRS (hrs_db + hrs-worker)  |  HealthOS (opr_db + opr-worker)
   catalog, plans, orgs, 7-state subscriptions,  |  employees, leave, 50%-rule        |  OPD/IPD/clinical, lab, pharmacy,
   OIDC/JWKS, outbox, telemetry                   |  payroll, geofence+OTP attendance, |  separate Patient Portal + WhatsApp,
                                                  |  /_umbrella/* contract             |  /_umbrella/* contract
   ↘ Redis/Valkey (ACLs + Streams, XADD *) ↙          Signed webhooks (HMAC-SHA256, 7-step backoff, DLQ) → standalone apps
```

Hierarchy: **Customer Account** (commercial/billing root) → optional **Customer Group** (never
implicit entitlement inheritance) → **Legal Entity** (statutory employer, GSTIN/tax id) → **Operating
Organization** (independent subscriptions per product) → **Branches**.

- **1-form onboarding** creates Customer, Legal Entity, Org, Main Branch and a **7-day hashed owner
  invite** in one ACID transaction, without an empty group.
- **Group purchasing** = explicit commercial contract + explicit per-child subscriptions.
- `identities` hold an opaque `issuer_subject` and encrypted/hashed verified contacts and log in to many
  orgs through `organization_memberships`. **Patients live only in `opr_db`** (own OIDC client, bundle,
  cookie, audience; never auto-merged by phone).

### §4 Integration modes

| Dimension          | Mode 1 — first-party integrated (HRS, HealthOS, future)                                                                             | Mode 2 — standalone/external (POS, mobile, spinoffs)                                                                                        |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth               | OIDC Authorization Code + PKCE S256 → BFF session + per-product audience JWT (ES256, 15 min)                                        | OIDC Code + PKCE S256 (public client, no secret; confidential via `private_key_jwt`)                                                        |
| UI                 | Same-origin Caddy sub-paths (`app.suntek.app/hrs/*`) + signed `manifest.json` pinned by SHA-256; zero shell edits for product #3/#4 | Own binary / mobile / external SPA                                                                                                          |
| Subscription guard | Gateway + `@suntek/entitlement-guard`, L1 15 s / L2 Redis via outbox → streams; mutations fail closed on stale                      | User token (5–15 min) + signed **offline Entitlement Lease** (default max 4 h; high-risk mutations need online freshness) + signed webhooks |
| Lifecycle          | `/_umbrella/health`, `/provision`, `/export`, `/lifecycle` via mTLS + signed command (≤ 5 min)                                      | Consumes `subscription.state_changed.v1`, `agreement.published.v1`; optional `/_umbrella/health`                                            |
| Analytics          | Worker pushes allow-listed counters to `POST /v1/telemetry/daily-rollups`                                                           | SDK batches allow-listed counters daily                                                                                                     |

### §5 Subscription lifecycle, dunning, maintenance, break-glass

| State              | Reads                        | Mutations                                                                           | Workers                               | Meaning                               |
| ------------------ | ---------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------- |
| `trial`            | allowed                      | allowed within trial modules/quotas                                                 | active                                | evaluation (`trial_ends_at` required) |
| `active`           | allowed                      | allowed within plan quotas                                                          | active                                | paid/current                          |
| `grace_period`     | allowed                      | allowed until `grace_until`                                                         | active + dunning retries              | overdue retry window                  |
| `read_only`        | allowed                      | **403 PRODUCT_READ_ONLY** except `/_umbrella/export` and owner `/agreements/accept` | business jobs paused; exports allowed | viewing/export window                 |
| `suspended`        | billing/recovery only        | **403 PRODUCT_SUSPENDED**                                                           | all business jobs paused              | reversible commercial/security hold   |
| `deactivated`      | Umbrella export/billing only | **404** on product routes                                                           | stopped; `retention_until` clock      | ended; reversible before purge        |
| `archived_deleted` | none                         | **404**                                                                             | purge verified (tombstone)            | permanent termination                 |

- `archived_deleted` has no outgoing transitions. A `billing_webhook` can never clear a **security**
  suspension. Purge needs `legal_hold = false`, expired `retention_until`, customer notification,
  **two-person operator confirmation** and a fresh online hold re-check (fail closed).
- **Maintenance**: `products.status = 'maintenance'` (global) or the subscription `maintenance_mode`
  flag → **503 MAINTENANCE_MODE** + `Retry-After` (generic message on public patient routes) without
  touching billing state.
- **Break-glass support**: zero standing access. Support requests a grant (`ticket_ref`, reason,
  explicit scopes, ≤ 120 min) → customer owner approves with step-up MFA → operator exchanges it for a
  short-lived `grant_id`-bound token; clinical/payroll PII masked by default; every request audited in
  both Umbrella and product audit tables.

---

## Part III — Low-level design

### §6 `umbrella_db` DDL (V4 baseline)

Rules: PG 18 `uuidv7()` for event/history/session/audit tables, `gen_random_uuid()` for entities, no
pgcrypto, money as `bigint` minor units (paise).

Enums: `integration_mode`, `product_status`, `org_status`, `member_status`, `subscription_state`,
`agreement_status`, `support_status`, `outbox_status`, `delivery_status`, `actor_kind_type`.

| Group                  | Tables (V4)                                                                                                                                                                                    | Implemented in                                                         |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 1 Identity & operators | `identities`, `platform_admins`                                                                                                                                                                | 0002 (`identity` schema) + `platform_admin_sessions`, `otp_challenges` |
| 2 Catalog              | `products`, `product_plans`, `oauth_clients`                                                                                                                                                   | 0003                                                                   |
| 3 Hierarchy            | `customers`, `customer_groups`, `legal_entities`, `organizations`, `branches`                                                                                                                  | 0003                                                                   |
| 4 Access               | `organization_memberships`, `roles`, `permissions`, `role_permissions`, `membership_roles`, `sessions`, `invites`, `otp_challenges`                                                            | 0002/0003                                                              |
| 5 Commercial           | `subscriptions`, `organization_quota_counters`, `subscription_history`, `legal_hold_history`, `billing_accounts`, `invoices`, `payment_events`, `product_agreements`, `agreement_acceptances`  | 0003 (billing tables: Sprint 6)                                        |
| 6 Events               | `telemetry_metric_catalog`, `telemetry_daily_rollups`, `support_grants`, `outbox_events`, `webhook_endpoints`, `webhook_deliveries`, `processed_events`, `audit_events`, `idempotency_records` | 0003/0004 (webhook tables: Sprint 3)                                   |
| 7 Triggers             | `reject_append_only_mutation` (history, audit, payment_events, legal_hold_history), `protect_published_agreement`, `guard_last_active_owner`                                                   | 0005                                                                   |

Key constraints kept from V4: composite tenant FKs (`(customer_id, legal_entity_id)`,
`(organization_id, membership_id, identity_id)`, `(product_id, plan_id)`,
`(organization_id, product_id, subscription_id)`); `one_primary_billing_owner_per_org`;
`one_current_published_agreement`; `subscriptions` checks (trial→`trial_ends_at`, grace→`grace_until`,
deactivated→`deactivated_at`, retention requires deactivation); `subscriptions_purge_due_idx`;
`outbox_due_idx`; `webhook_due_idx`; `invoices.total_minor = subtotal_minor + tax_minor`;
`payment_events` unique `(provider, provider_account_ref, provider_event_id)` and append-only.

### §7 RLS and role separation

- Product DBs: non-owner `suntek_app` role (`NOSUPERUSER NOBYPASSRLS NOCREATEROLE`), every tenant table
  `ENABLE` + `FORCE` RLS with the canonical policy (USING + WITH CHECK).
- Umbrella: tenant self-service (`/v1/me/*`, `/v1/customer/*`) → `umbrella_tenant_svc` under FORCE RLS;
  operator console, outbox relay, dunning and pre-org login → `umbrella_control_svc`,
  `umbrella_auth_svc`, `umbrella_worker_svc` with explicit grants on their tables only — never a
  client-settable GUC.

### §8 Identity, ES256, refresh, gateway trust

- ES256 everywhere; private keys stay in OCI Vault / Azure Key Vault EC-HSM. Overlapping `kid`
  rotation keeps the retired public key in `/.well-known/jwks.json` for `max_token_ttl +
max_lease_ttl + 5 min`.
- **Access token claims**: `iss`, `sub` (opaque `issuer_subject`), `aud` (`healthos-api`,
  `suntek-hrs-api`, `umbrella-console`, `umbrella-shell`), `sid`, `jti`, `org_id`,
  `membership_version`, `scope`, `iat`, `nbf`, `exp`, optional `grant_id`. TTL 15 min. No permission
  arrays; check `membership_version` quickly.
- **Refresh rotation (RFC 9700, multi-tab safe)**:
  1. Browser takes `navigator.locks.request('suntek:refresh', …)` and broadcasts new tokens on
     `BroadcastChannel`.
  2. Sends `HttpOnly; SameSite=Strict; Secure` refresh cookie + `Idempotency-Key: <client_op_id>` +
     `X-Requested-With: suntek-web`.
  3. Server locks the session row `FOR UPDATE`; if rotated within 5 s and `(old_hash, client_op_id)`
     matches a live idempotency record, return the recorded (encrypted) successor; otherwise revoke the
     whole `token_family_id` and child sids in PostgreSQL and Redis (TTL ≥ max_token_ttl + 120 s) → 401.
- **Gateway → downstream**: gateway terminates cookies/OIDC, enforces CSRF, strips client `X-Auth-*`,
  attaches mTLS + ES256 `X-Service-Assertion` (exp ≤ 30 s, `aud`, `jti` replay cache in Redis, HTTP
  method, URI path, `body_sha256`, `org_id`, `sid`, `membership_version`).

### §9 API contracts and error envelope

Envelope: `{ "error": { "code", "message", "productKey"?, "retryable", "details"? }, "requestId" }`.
Status map: 400 VALIDATION_ERROR · 401 UNAUTHORIZED · 403 PRODUCT_READ_ONLY / PRODUCT_SUSPENDED /
AGREEMENT_PENDING / FORBIDDEN · 404 NOT_FOUND (incl. deactivated/archived product routes) · 409
VERSION_CONFLICT / INVALID_TRANSITION / LEGAL_HOLD_ACTIVE / QUOTA_EXCEEDED · 423 ACCOUNT_LOCKED · 429
RATE_LIMITED · 503 MAINTENANCE_MODE (+ Retry-After).

| Area          | Endpoint                                                                                                                                                                | Contract                                                                                                                 | Sprint              |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------- |
| Products      | `POST /v1/admin/products`                                                                                                                                               | register integrated/standalone product; returns `productId`, `oauthClientId`, one-time secret instructions               | 1 (OAuth client: 2) |
| Organizations | `POST /v1/admin/organizations`                                                                                                                                          | idempotent Customer + Legal Entity + Org + Main Branch + hashed 7-day owner invite (token once, body only)               | 1 ✔                 |
| Subscriptions | `PATCH /v1/admin/organizations/{orgId}/subscriptions/{productKey}/state`                                                                                                | `{ targetState, expectedVersion, reasonCode, reasonText? }` + Idempotency-Key → `{ …, version, propagation: "pending" }` | 1 ✔                 |
| Agreements    | `POST /v1/admin/products/{productKey}/agreements/{key}/publish`                                                                                                         | immutable bytes in object storage + server SHA-256; invalidate agreement gates                                           | 4                   |
| Support       | `POST /v1/admin/support-grants`, `POST /v1/me/support-grants/{id}/approve`, `POST /v1/admin/support-grants/{id}/token`                                                  | scoped ≤ 120 min grant, owner step-up approval, token exchange                                                           | 6                   |
| Identity      | `POST /v1/identity/auth/login`, `/switch-org`, `/refresh`, `/invites/accept`, `/otp/send`, `/otp/verify`; `/.well-known/openid-configuration`, `/.well-known/jwks.json` | Argon2id, atomic OTP + lockout, multi-org switch, OIDC discovery                                                         | 2                   |
| Workspace     | `GET /v1/me/workspace`                                                                                                                                                  | memberships + subscribed integrated products (excluding deactivated/archived) + verified manifests                       | 3–4                 |
| Telemetry     | `POST /v1/telemetry/daily-rollups`                                                                                                                                      | workload mTLS/JWT; catalog lookup; `.strict()` positive ints → 202 `{accepted, rollupDate}`; 400 on unknown metric       | 5                   |
| Webhooks      | `POST /v1/webhooks/razorpay`, `/stripe`                                                                                                                                 | constant-time raw-body HMAC, `payment_events` dedupe → invoice/dunning reconciliation                                    | 6                   |

Example payloads (V4): toggle request `{ "targetState": "read_only", "expectedVersion": 42,
"reasonCode": "PAYMENT_GRACE_EXPIRED", "reasonText": "Overdue >7d" }` → 200 `{ organizationId,
productKey, state, version: 43, propagation: "pending" }` / 409 VERSION_CONFLICT with current version
and state. Telemetry `{ rollupDate, organizationId, productKey, metrics: [{ metricKey, value }] }`.
Lifecycle command (signed ES256, ≤ 5 min): `{ commandId, action: "purge", organizationId, productId,
subscriptionVersion, legalHold: false, approvalRef, expiresAt }`.

### §10 Redis, outbox relay, webhooks, leases

| Key / stream               | TTL / type                               | Semantics                                                                      |
| -------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------ |
| `ent:{orgId}:{productKey}` | 15–30 s                                  | versioned entitlement JSON; mutations fail closed when stale/unavailable       |
| `revoked:sid:{sid}`        | max_access_ttl + skew + 120 s (≈ 1020 s) | revocation cache; PostgreSQL `sessions` is the source of truth                 |
| `stream:umbrella-events`   | stream, `XADD *`                         | durable fan-out; `event_id` in fields, never as stream ID                      |
| `ent:invalidate`           | Pub/Sub                                  | latency hint only; stream consumer + 15 s L1 TTL guarantee convergence         |
| `rl:{scope}:{key}`         | sliding window (Lua)                     | atomic; fail closed for auth/OTP/admin; fail open only for non-sensitive reads |

Outbox relay loop: (1) `SELECT … WHERE (pending AND available_at <= now()) OR (leased AND lease_until <
now()) ORDER BY created_at LIMIT 100 FOR UPDATE SKIP LOCKED`; (2) `attempts >= 10` → `dead` +
alert, else lease (`lease_owner`, `lease_until = now() + 30 s`, `attempts + 1`) and **commit**;
(3) outside the transaction `XADD stream:umbrella-events * event_id <uuid> payload <json>`; (4) ack
`published` only `WHERE status = 'leased' AND lease_owner = :worker`; (5) consumers insert into
`processed_events ON CONFLICT DO NOTHING` and apply only `aggregate_version > cached_version`.

Webhooks: `X-Suntek-Signature: t=<ts>,v1=<hmac>`, ±300 s replay window, constant-time check before
JSON parse, backoff immediate → 30 s → 2 m → 10 m → 1 h → 6 h → 24 h → dead (with jitter), SSRF
IP/redirect protection. Standalone apps lock to local read-only when the lease expires.

---

## Part IV — Portability, repository, plan

### §11 Cloud portability

| Layer    | Interface                        | OCI (pilot)                                        | Azure Central India                                    |
| -------- | -------------------------------- | -------------------------------------------------- | ------------------------------------------------------ |
| Compute  | amd64 + arm64 OCI images + Caddy | Always Free ARM VM (A1.Flex) / Container Instances | Container Apps / AKS + Front Door                      |
| Database | PostgreSQL 18 wire               | PG 18 container/VM → dedicated DB systems          | Azure Database for PostgreSQL 18 Flexible (avoid B1ms) |
| Cache    | Redis protocol                   | Valkey / Redis 7.4 with ACLs                       | Azure Managed Redis (full Streams)                     |
| Objects  | `IObjectStore`                   | OCI Object Storage (S3 compat)                     | Azure Blob (native SDK adapter)                        |
| Keys     | `ISigner` (ES256)                | OCI Vault P-256                                    | Key Vault EC-HSM P-256                                 |

OCI S3 quirks (keep inside the adapter): `requestChecksumCalculation: "WHEN_REQUIRED"`; lifecycle via
native OCI API, not S3 XML; CORS responses are fixed.

### §12 Monorepo and environment

```
apps/      umbrella-console-web, workspace-shell-web, patient-portal-web
services/  umbrella-api, identity-api, outbox-relay, webhook-delivery, telemetry-ingest, billing-dunning   (+ gateway-bff: owner decision 2)
products/  suntek-hrs/{api,workers,web,migrations}, healthos/{…}, product-starter/
packages/  contracts, auth-client, entitlement-guard, tenant-db, telemetry-sdk, object-store, key-signer, ui   (+ crypto-kit, db-migrate)
infra/     docker/compose.dev.yml, caddy/Caddyfile, terraform/{oci,azure,modules}
docs/      adr/, runbooks/, threat-models/
```

`.env.example` keys from V4: `APP_ENV`, `UMBRELLA_DB_URL`, `UMBRELLA_TENANT_DB_URL`, `HRS_DB_URL`,
`OPR_DB_URL`, `REDIS_URL`, `JWT_SIGNING_PROVIDER` (`local_es256 | oci_vault_es256 | azure_kv_es256`),
`JWT_KEY_REF`, `GATEWAY_ASSERTION_KEY_REF`, `STORAGE_PROVIDER`, `SMS_PROVIDER` (`console | msg91`).

Health-OPR reuse matrix (background only — owner: Health-OPR is out of scope): keep BigInt paise money,
TZ helpers, `withTenant` pattern, phone normaliser, CSV sanitisation, patient review/WhatsApp consent
flow; exclude HS256 JWTs without sid/jti/revocation, payroll `not_employed` LOP bug, circular imports,
single-DB monolith, non-atomic OTP/lockout, mixed patient/staff bundles.

### §13 Delivery plan, SLO gates, defaults

Build order (8 sprints): 0 foundation → 1 umbrella_db + control-plane APIs + state machine + quotas →
2 identity OIDC/PKCE, JWKS, MFA, multi-tab refresh, gateway mTLS assertions → 3 outbox relay, inbox,
entitlement guard → 4 console UI, onboarding, toggle UI, agreements + owner sign-off → 5 HRS + HealthOS
planes, `/_umbrella/*`, manifests, telemetry → 6 billing accounts, Razorpay/Stripe, dunning,
break-glass, standalone leases + webhooks → 7 OCI pilot, backup/restore drills, RLS/concurrency/chaos
gates, pre-prod security review.

**Mandatory acceptance gates** (tracked in §16):

1. HRS outage → zero errors on HealthOS/Umbrella.
2. Two-tenant RLS suite proves zero leakage across pooled connections and workers.
3. Concurrent toggles with the same `expectedVersion`: one success, others 409.
4. Stale/unreachable entitlement fails closed on all mutations (403/503).
5. A revoked `sid` fails the next request within TTL + skew.
6. `legal_hold = true` or unreachable Umbrella blocks `/_umbrella/lifecycle` purge.
7. Unknown telemetry metrics → 400.
8. OCI and Azure `IObjectStore` + `ISigner` pass the identical conformance suite.

Business defaults: trial 14 d, grace 7 d, read-only 30 d, retention 365 d, offline lease 14 400 s,
India billing adapter Razorpay.

---

## §15 Deviation register (implementation vs V4)

| #   | V4 says                                                 | Implementation                                                                                              | Why / authority                                             |
| --- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| D1  | Identity in separate `id_db`                            | `identity` schema inside `umbrella_db`, role `umbrella_auth_svc`                                            | Owner decision 1, ADR 0003                                  |
| D2  | Gateway inside "BFF / API gateway" box                  | Dedicated `services/gateway-bff`; Caddy only TLS/headers                                                    | Owner decision 2                                            |
| D3  | Assertion ≤ 60 s (§2) vs ≤ 30 s (§8)                    | 30 s, ±5 s skew                                                                                             | Owner decision 3                                            |
| D4  | RLS only described for product DBs                      | 15 Umbrella tenant tables FORCE RLS with role-scoped policies                                               | Owner decision 4, ADR 0004                                  |
| D5  | Last-owner trigger counts rows                          | Advisory lock per org before counting (race-free)                                                           | Owner decision 5                                            |
| D6  | `idempotency_records` PK `(scope_key, idempotency_key)` | uuidv7 PK, nullable `organization_id`, tenant/global partial unique indexes, expiry index                   | Owner decision 6                                            |
| D7  | `oauth_clients.client_kind` includes `patient_portal`   | Removed; HealthOS owns patient auth                                                                         | Owner decision 8, ADR 0005                                  |
| D8  | Sessions table also has `admin_id`                      | Separate `identity.platform_admin_sessions` (operators never share customer sessions)                       | Architect, PROJECT_CONTEXT §4                               |
| D9  | Redis 7.4                                               | Valkey 8.1 (Redis-protocol, BSD)                                                                            | ADR 0002                                                    |
| D10 | MinIO for dev S3                                        | SeaweedFS (MinIO images withdrawn)                                                                          | ADR 0008                                                    |
| D11 | `subscription_history` has no category                  | `reason_category` (+ `state_reason_code/category` on subscriptions) so webhooks cannot clear security holds | ADR 0007                                                    |
| D12 | —                                                       | `products.version` for optimistic product lifecycle changes                                                 | Sprint 1 (needed for `expectedVersion` + outbox versioning) |
| D13 | Outbox/audit without request id                         | `subscription_history.request_id` + audit `request_id`                                                      | Traceability                                                |
| D14 | `POST /v1/admin/products` returns `oauthClientId`       | Deferred: OAuth clients are created by identity-api (Sprint 2); response gains `oauthClientId` then         | Sequencing                                                  |
| D15 | Toggle field `targetState`                              | `targetState` (aligned in Sprint 1)                                                                         | V4 §9                                                       |
| D16 | Webhook/billing/invoice tables in baseline DDL          | Added in the sprint that first uses them (expand-only)                                                      | Avoid unused schema                                         |
| D17 | Gateway trusts the identity token alone                 | Gateway also checks `revoked:sid:*` on every protected request (503 if Valkey is down)                      | ADR 0009                                                    |
| D18 | mTLS between gateway and services from day one          | Signed single-use assertions now; mTLS terminated by the deployment proxy in Sprint 7                       | ADR 0009                                                    |
| D19 | All mutations fail closed on stale snapshots            | R-5 grace only while the umbrella is unreachable; fresh suspended/read-only leases enforced at once         | ADR 0010                                                    |
| D20 | Shell fetches product manifests at runtime              | Operators pin uploaded, hashed manifests; the shell never fetches from products                             | ADR 0011                                                    |

## §16 Acceptance-gate traceability

| Gate                                  | Status                                                                                      | Evidence                                                             |
| ------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| 1 Product outage isolation            | ⏳ Sprint 5/7                                                                               | —                                                                    |
| 2 Two-tenant RLS (pooled + workers)   | 🟡 Umbrella tables done (Sprint 1); product DBs Sprint 5                                    | `services/umbrella-api/tests/integration/db/umbrella-schema.test.ts` |
| 3 Concurrent toggles 1×200 / N×409    | ✅ Sprint 1                                                                                 | `tests/integration/api/admin-api.test.ts` ("parallel toggles")       |
| 4 Stale entitlement fails closed      | ✅ Sprint 3 (D19); Sprint 4 adds org-suspended, agreement-pending and maintenance denials   | `packages/entitlement-guard` tests, `api/entitlements.test.ts`       |
| 5 Revoked sid fails within TTL + skew | 🟡 operator sessions (Sprint 1, DB check); customer sids Sprint 2                           | admin-api.test.ts ("revoked or non-MFA session")                     |
| 6 Legal hold blocks purge             | 🟡 toggle refuses `archived_deleted` under hold (Sprint 1); `/_umbrella/lifecycle` Sprint 5 | admin-api.test.ts ("routes purge to the two-person workflow")        |
| 7 Unknown telemetry metric → 400      | ⏳ Sprint 5                                                                                 | —                                                                    |
| 8 OCI/Azure conformance               | 🟡 S3 conformance suite exists (SeaweedFS); OCI/Azure Sprint 7                              | `packages/object-store`, `packages/key-signer` tests                 |
