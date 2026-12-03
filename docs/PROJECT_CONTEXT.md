# Suntek Ecosystem — Project Context (living record)

> Read this first. It records what is built, every owner decision and its reason, and what is not
> built yet. Update it in the same pull request whenever a feature, decision or deployment fact
> changes. The canonical architecture is
> [`docs/architecture/SUNTEK_UMBRELLA_MASTER_ARCHITECTURE_V4.pdf`](architecture/SUNTEK_UMBRELLA_MASTER_ARCHITECTURE_V4.pdf)
> ("V4"); `CLAUDE.md` holds the engineering rules; ADRs in [`docs/adr`](adr/README.md) record every
> deliberate departure from V4. A complete text digest of the PDF, the deviation register and the
> acceptance-gate tracker live in [`architecture/V4_DIGEST.md`](architecture/V4_DIGEST.md).

## 1. Goal

Suntek is a multi-tenant, multi-product B2B SaaS company. One **Umbrella Control Plane** (operator
console + control-plane API) and one **shared Identity/OIDC platform (ES256)** govern:

- **First-party integrated products** — Suntek-HRS (HR, geofence/OTP attendance, statutory payroll)
  and HealthOS / Suntek-OPR (OPD/IPD, clinical, lab, pharmacy, isolated Patient Portal and WhatsApp),
  plus future products (Retail, Manufacturing).
- **Standalone / external apps** — desktop POS, mobile and spinoffs via OIDC + PKCE (S256), signed
  offline Entitlement Leases and HMAC-signed webhooks.

Operators register products and plans without changing Umbrella code, onboard customer hierarchies
(Customer Account → optional Group → Legal Entity → Operating Organization → Branches, with a 1-form
fast path), subscribe one organization to one or many products, and control each subscription with a
single 7-state toggle (`trial`, `active`, `grace_period`, `read_only`, `suspended`, `deactivated`,
`archived_deleted`) with real-time enforcement, immutable agreements, maintenance mode, customer-
approved break-glass support, Razorpay/Stripe dunning and zero-PII telemetry. Hosting starts near-zero
cost on Oracle Cloud (Mumbai/Hyderabad) and stays portable to Azure Central India through adapters.

## 2. Repository facts (owner, 2026-12-03)

- **`anish-2025dev/SUNTEK` is the main repository** for the whole ecosystem, built from the root as a
  pnpm monorepo. The repository is **public** for now.
- **`Health-OPR` is out of scope.** It is a different architecture; nothing is ported from it
  automatically. (V4 §12's reuse matrix is treated as background only.)
- Branches: `main` (releases only), `qa` (staging), `dev` (integration). Work happens on `feature/*`
  or `fix/*` branches; every pull request targets **`dev`**. `main` receives only promotion PRs from
  `dev`/`qa`. Conventional commits are required.
- Current build focus: **the Umbrella** (control plane, identity, gateway, shared SDKs, consoles).
  Product planes (Suntek-HRS, HealthOS) come after the Umbrella is complete.

## 3. Owner decisions on V4 contradictions (2026-12-03)

| #   | Topic                      | Decision                                                                                                                                                                                                                                                                                                          |
| --- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Identity database          | Identity tables live in `umbrella_db` under a separate **`identity` schema**, accessed by the `umbrella_auth_svc` role. Physical DB separation can follow later via expand-and-contract. ([ADR 0003](adr/0003-identity-schema-in-umbrella-db.md))                                                                 |
| 2   | Gateway / BFF              | Add **`services/gateway-bff/`** in Sprint 2. Caddy does edge TLS/headers only; the BFF does session validation, revocation, entitlement checks and downstream ES256 service assertions.                                                                                                                           |
| 3   | Service assertion lifetime | **30 seconds**: `exp - iat <= 30`, clock skew at most ±5 s, enforced in code, docs and tests.                                                                                                                                                                                                                     |
| 4   | Umbrella RLS               | **15 tenant-owned Umbrella tables** get `ENABLE + FORCE ROW LEVEL SECURITY`. Policies are role-scoped (`TO <role>`) because permissive policies OR together; control-role policies stay narrow. Tests cover missing, empty and cross-tenant contexts. ([ADR 0004](adr/0004-umbrella-rls-role-scoped-policies.md)) |
| 5   | Last active owner          | Take a transaction-scoped **advisory lock on the organization before** modifying membership rows; the trigger remains as a defensive safeguard and takes the same lock.                                                                                                                                           |
| 6   | Indexes / partitioning     | Add tenant-leading indexes; idempotency gets `(organization_id, scope_key, expires_at)`; tenant-scoped uniqueness includes `organization_id`. Append tables use `uuidv7()` keys so they can be range-partitioned later without key changes.                                                                       |
| 7   | Retention / pruning        | Provisional (pending compliance review): audit 7 years; published outbox + delivered webhooks 30 days; sessions/OTP 90 days after expiry. Webhook delivery history is archived before deletion; unsettled events are never deleted.                                                                               |
| 8   | Patient identity           | **HealthOS-only patient authentication.** `patient_portal` is removed from Umbrella `oauth_clients`; HealthOS validates subscription entitlement itself. Umbrella never stores patient data.                                                                                                                      |

## 4. Engineering decisions delegated to the architect (2026-12-03)

The owner asked for stack, security and domain choices "according to what actually works". Each is
recorded here and, where it departs from V4, in an ADR.

### 4.1 Stack (verified against registry versions on 2026-12-03)

| Area          | Choice                                                                                                                                   | Why                                                                                                                      |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Runtime       | Node 22 LTS (`>=22.12`), ESM, strict TypeScript **6.0**                                                                                  | TS 7 (native) is not yet supported by `typescript-eslint` (peer `<6.1`).                                                 |
| HTTP          | **Fastify 5** + `fastify-type-provider-zod` + `@fastify/swagger` (OpenAPI 3.1)                                                           | Zod schemas at the route boundary produce typed handlers and the OpenAPI contract from one source.                       |
| Validation    | Zod 4                                                                                                                                    | V4 mandates Zod; `.strict()` schemas everywhere.                                                                         |
| SQL           | **Kysely** (parameterised query builder) + raw `pg` pool                                                                                 | Type-safe parameterised SQL in repositories; no ORM magic.                                                               |
| Migrations    | Plain `.sql` files + a small forward-only runner (`@suntek/db-migrate`, checksums + advisory lock)                                       | Keeps V4 DDL verbatim-reviewable; supports expand-and-contract and non-transactional `CREATE INDEX CONCURRENTLY`.        |
| Packages      | **pnpm workspaces**                                                                                                                      | Matches `pnpm audit` in the CI gate; strict dependency isolation.                                                        |
| Cache/streams | **Valkey 8** (BSD, Redis-protocol) via `ioredis`                                                                                         | Redis 7.4+ is RSAL/SSPL-licensed; Valkey is a drop-in for Streams/ACLs and is what OCI/Azure-neutral self-hosting needs. |
| Tests         | Vitest; integration against real PostgreSQL 18 / Valkey / SeaweedFS S3 (Docker Compose locally, GitHub Actions service containers in CI) | Real engines for security boundaries. ([ADR 0006](adr/0006-ci-ephemeral-service-containers.md))                          |
| Passwords     | Argon2id (`@node-rs/argon2`)                                                                                                             | V4 §9.                                                                                                                   |
| JWT           | `jose`, **ES256 only**; `alg` allow-list `['ES256']`                                                                                     | V4 §8.                                                                                                                   |

### 4.2 Security

- **Field encryption**: envelope encryption, AES-256-GCM per value with a random 96-bit nonce; the data
  key is provided by `ISecretProvider` (local key file in dev/test, OCI Vault in production, Azure Key
  Vault later). Lookup hashes are HMAC-SHA-256 with a separate per-environment key over normalised
  values (lower-cased email, E.164 phone). Ciphertext carries a key id for rotation.
- **Signing**: `ISigner` with `local_es256` (dev/test, PEM from env/file), `oci_vault_es256` and
  `azure_kv_es256` adapters (Sprint 7). Keys rotate with overlapping `kid`s in JWKS.
- **mTLS**: an internal CA (script-generated, `infra/pki`) issues service certificates; mTLS is
  enforced between gateway and downstream services in every deployed environment.
- **MFA**: operators must use TOTP (RFC 6238). Customer owners approving break-glass step up with TOTP
  if enrolled, else SMS OTP.
- **Cloud**: no OCI tenancy is assumed. Sprints 0–6 use local signers and SeaweedFS (S3-compatible); Sprint 7 wires OCI.
- **Domains**: `suntek.app`, `console.suntek.app`, `app.suntek.app` are placeholders, configured by env.

### 4.3 Domain rules (provisional seed values; adjustable per plan)

- Plan defaults from V4 §13: trial 14 d, grace 7 d, read-only 30 d, retention 365 d, offline lease 4 h,
  billing adapter Razorpay (Stripe adapter behind `IPaymentGateway`).
- **Subscription transitions** (`archived_deleted` is terminal):
  - `trial` → `active`, `grace_period`, `read_only`, `suspended`, `deactivated`
  - `active` → `grace_period`, `read_only`, `suspended`, `deactivated`
  - `grace_period` → `active`, `read_only`, `suspended`, `deactivated`
  - `read_only` → `active`, `suspended`, `deactivated`
  - `suspended` → `active`, `read_only`, `deactivated`
  - `deactivated` → `active` (only before purge starts), `archived_deleted`
  - `archived_deleted` → none
  - A `billing_webhook` actor can never leave `suspended` when the current reason category is
    `security`. Moving to `archived_deleted` requires `legal_hold = false`, expired `retention_until`,
    two distinct operator approvals and a fresh control-plane hold check.
- **Operator roles**: `super_admin` (everything), `billing_ops` (commercial states, plans, invoices),
  `support_ops` (read + request break-glass), `auditor` (read-only). Purge needs two different
  operators, one of them `super_admin`.
- **Ownership**: multiple active owners allowed; at least one always remains. Primary-billing-owner
  change is two-step (current owner nominates, nominee accepts); an operator can force it only as
  `super_admin` with a ticket reference, fully audited.
- **Break-glass scopes**: `read:config`, `read:operational` (no clinical/payroll content),
  `read:audit`, `write:config`. Masking of clinical/payroll PII is always on; no unmask scope exists.
  Maximum 120 minutes; any active owner may approve with step-up MFA.
- **Group purchasing**: a group contract is a commercial record only; each organization still holds
  its own explicit subscriptions (no inheritance).
- **Product build order** (after Umbrella): Suntek-HRS, then HealthOS OPD + Patient Portal; IPD, lab and
  pharmacy are new HealthOS features afterwards.
- **Payroll proration** for joiners/leavers: open question, decided when Suntek-HRS is built.
- **Invoices**: gap-free number sequence per legal entity per Indian financial year; GST rates live in
  effective-dated rule records (never hard-coded). Razorpay first.
- **DPDP Act 2023**: legal requirements are **not** invented; consent/rights flows wait for legal input.

## 5. What is built

| Sprint | Scope                                                                                                                                                                                                                                                                                                                                                                                                                                           | Status               |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| 0      | Monorepo, tooling, Docker Compose (PG 18, Valkey 8, SeaweedFS S3), DB role bootstrap, migration runner, `@suntek/contracts`, `@suntek/key-signer` (ES256), `@suntek/crypto-kit`, `@suntek/tenant-db`, umbrella-api skeleton, 7-gate CI + CD                                                                                                                                                                                                     | PR #1 → `dev`        |
| 1      | `umbrella_db` migrations 0002–0006 (identity schema, catalog, hierarchy, RBAC, subscriptions, events, append-only/agreement/last-owner triggers, 15-table role-scoped RLS, grants); operator API: ES256 admin auth bound to MFA sessions, idempotency, product catalog/plans/telemetry metrics, 1-form onboarding (encrypted PII, hashed one-time owner invite), single-toggle state machine, legal hold, history, audit, atomic quota counters | PR → `dev`           |
| 2      | identity-api (OIDC PKCE `S256`, ES256 JWKS, TOTP MFA, refresh-family rotation, revocation) and gateway (signed assertions, `X-Auth-*` stripping, revocation cache); ADR 0009                                                                                                                                                                                                                                                                    | PR #3 merged → `dev` |
| 3      | Outbox relay + janitor, Valkey streams and consumer dedupe, signed entitlement leases and `@suntek/entitlement-guard` (R-5 grace, D19), signed outbound webhooks with SSRF guard (migration 0008), SDK pack/publish; ADR 0010                                                                                                                                                                                                                   | PR → `dev`           |
| 4a     | Migration 0009; operator APIs for maintenance, org suspension (in-transaction session revocation), pinned UI manifests and content-addressed agreements; lease claims `org_active`/`agreement_pending`; `/v1/me` staff shell API with RLS-bound member guard; ADR 0011                                                                                                                                                                          | PR #5 merged → `dev` |
| 4b-1   | `@suntek/ui` (tokens, primitives, API client, SRI product loader); `apps/workspace-shell-web` (sign-in + TOTP, org picker/switch, agreement gate, access states, isolated product frames); Caddy edge with strict CSP; shell Playwright exit gate; ADR 0012                                                                                                                                                                                     | PR #6 merged → `dev` |
| 4b-2   | `apps/umbrella-console-web` (operator TOTP sign-in, products/plans/manifests/agreements, orgs with 1-form onboarding, toggle with 409 reconciliation, legal hold, maintenance, suspension, webhooks, audit); console edge site; console Playwright suite; shared transition table; ADR 0013                                                                                                                                                     | PR → `dev`           |
| 5.0    | Migration 0010 (access catalogs, admins, phone members, branch versions, company code); catalog operator API; `/v1/me/org/*` tenant administration; `/_internal/v1/access/resolve`, branch listing and peer member provisioning; `@suntek/access-context`; gateway `PRODUCT_ROUTES`; vendored SDK tarballs; shell Organization area; phone-member Playwright journey; ADR 0014                                                                  | PR → `dev`           |
| 5a-0   | `templates/product-starter/` + `scripts/product/scaffold.mjs` (proven by scaffolding and testing a product in CI); SDK adds `db-migrate`, `worker-kit`; `productHealth` contract; webhook-dispatcher readiness on its own Valkey connection; suntek-hrs bootstrap built locally (awaiting repository)                                                                                                                                           |

See [`docs/roadmap.md`](roadmap.md) for the sprint plan.

### Sprint 1 notes

- Operator tokens are verified against `IDENTITY_JWKS_JSON` until identity-api (Sprint 2) serves JWKS;
  every request also checks the live, MFA-verified `platform_admin_sessions` row, so revocation is
  immediate. Without auth configuration every `/v1/admin/*` route fails closed with 401; staging,
  demo and production refuse to start without it.
- Mutations need `Idempotency-Key`. The record commits with the business writes, so failures leave
  nothing behind; a replay returns the stored body (one-time secrets such as the invite token are
  redacted to `null`).
- The owner invite token is returned once (response body only), stored as SHA-256 and expires after
  7 days. Email delivery arrives with the notification service (Sprint 2).
- `consumeQuota` (atomic conditional upsert) is ready for the entitlement guard (Sprint 3).

## 6. Deployment state

Nothing is deployed. Target: Oracle Cloud Always Free ARM VM (pilot), staging from `qa`, production
from release tags on `main`. CD publishes `ghcr.io/anish-2025dev/suntek-umbrella-api` (amd64 + arm64,
SLSA provenance) on pushes to `dev`/`qa`/`main` and release tags. OCI deployment jobs are added in
Sprint 7, when the OCI tenancy details exist. Branch protection (required CI checks on `dev`, `qa`,
`main`) is configured by the owner in GitHub settings.

## 7. Open questions

- Payroll proration basis for joiners/leavers (Suntek-HRS).
- DPDP Act 2023 consent and data-principal rights requirements (legal input needed).
- Final retention periods (compliance review).
- OCI tenancy, compartment and Vault details (needed in Sprint 7).

**Decided by the architect under ambiguity** (safest reversible default; owner may override):

| Date       | Decision                                                                                                                                                                                                                | Where                                               |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| 2026-12-03 | R-5 grace applies only when the umbrella is **unreachable**; a fresh `suspended`/`read_only` snapshot is enforced at once (D19 vs V4 gate 4)                                                                            | `plans/sprint-3-events-entitlements-webhooks.md` A1 |
| 2026-12-03 | After the 24 h grace: read-only lock (reads continue if the last verified state allowed them; all writes 503)                                                                                                           | same, A2                                            |
| 2026-12-03 | GitHub Packages needs the owner scope: publish as `@anish-2025dev/suntek-<name>`; consumers alias them back to `@suntek/*`                                                                                              | same, A3                                            |
| 2026-12-03 | Route risk defaults: GET = read, other methods = **high** unless a route is explicitly allow-listed as low-risk                                                                                                         | same, E5                                            |
| 2026-12-03 | Product UI manifests are **pinned by operators** (uploaded, hashed, append-only, explicitly activated); the shell never fetches manifests from products (D20)                                                           | `plans/sprint-4-consoles-shell.md` B1               |
| 2026-12-03 | Agreement gate: every published agreement of a product must be accepted by an active **owner** with an MFA-verified session; a new version re-opens the gate                                                            | same, B4/B5                                         |
| 2026-12-03 | Organization suspension denies everything (reads too) and revokes all of the org's sessions; reversible by an operator                                                                                                  | same, B6                                            |
| 2026-12-03 | Agreement bodies ≤ 640 KiB decoded (base64 JSON must fit the gateway's 1 MiB body limit)                                                                                                                                | `plans/sprint-4-consoles-shell.md` B3               |
| 2026-12-03 | `/oauth2/authorize` and the code exchange apply the same MFA and organization-status rules as interactive sign-in (found by tests)                                                                                      | ADR 0009 §6                                         |
| 2026-12-03 | Until the owner publishes the SDK, product repos consume **vendored SDK tarballs** pinned by commit and SHA-256 (switch to the registry later = specifier change only)                                                  | `plans/sprint-5-product-enablement-and-hrs.md` A1   |
| 2026-12-03 | Product RBAC stays in umbrella: products ship an operator-pinned **access catalog** (permissions + system roles); products resolve a member's access via `/_internal/v1/access/resolve`, cached by `membership_version` | same, A2/A3                                         |
| 2026-12-03 | Gateway product routes come from `PRODUCT_ROUTES` config (`/v1/p/{productKey}/…`), never hardcoded product enums                                                                                                        | same, A4                                            |
| 2026-12-03 | Payroll golden files are hand-derived worked examples marked `adviser_verified: false` until the owner's adviser signs off                                                                                              | same, A8                                            |
| 2026-12-03 | The product starter template is built together with the first product repository (5a-0) so it is proven by a real bootstrap, instead of shipping unexercised files in 5.0                                               | `plans/sprint-5-product-enablement-and-hrs.md` P6   |
| 2026-12-03 | Product databases use product-prefixed roles (`<short>_owner`, `<short>_app`, `<short>_worker`), not a shared `suntek_app`: roles are cluster-global                                                                    | `plans/sprint-5-product-enablement-and-hrs.md` §7.3 |
| 2026-12-03 | Employees sign in with the organization's **company code** (8 characters, no look-alikes), created and rotated by owners/admins; rotation invalidates the previous code at once                                         | ADR 0014 §6                                         |
| 2026-12-03 | Role grant UI lists subscribed products with an active access catalog in any integration mode (standalone products have roles too), not only workspace products                                                         | ADR 0014 §5                                         |

## 8. Working agreement (owner, 2026-12-03)

- The owner asked for **continuous, autonomous delivery** sprint after sprint without waiting for
  input, **never compromising on testing or scalability**. Ambiguous business rules are decided by the
  architect with the safest reversible option and recorded here or in an ADR, never silently.
- Every sprint is its own `feature/sprint-N-*` branch (stacked on the previous one until it merges)
  with a PR into `dev`. The PRs are watched: CI failures and review comments are fixed on the branch.
- A sprint is done only when every CI gate passes locally with the exact `ci.yml` commands **after the
  final edit**, and then on GitHub Actions.

- **Update 2026-12-03 (owner):** the Suntek Final Architecture Package is the **ultimate goal / feature
  floor** ("update the ultimate goal but don't compromise with features"); each product and the
  umbrella live in **separate repositories**; **ask the owner before creating repositories, sessions
  or other chats**; save every plan and architecture before executing; analyse requirements and update
  this context before each phase; put a `CLAUDE.md` in every new repository and branch. The
  reconciled plan and the open owner questions R-1..R-6 are in
  [`architecture/ECOSYSTEM_MULTI_REPO_PLAN.md`](architecture/ECOSYSTEM_MULTI_REPO_PLAN.md).

## 9. How to resume in a new session

1. Read `CLAUDE.md`, this file, [`architecture/ECOSYSTEM_MULTI_REPO_PLAN.md`](architecture/ECOSYSTEM_MULTI_REPO_PLAN.md),
   [`architecture/V4_DIGEST.md`](architecture/V4_DIGEST.md),
   [`roadmap.md`](roadmap.md) and the ADR index.
2. `git fetch origin` and check the open PRs (`gh api repos/anish-2025dev/SUNTEK/pulls`); continue on
   the newest `feature/sprint-*` branch.
3. Local stack: `cp .env.example .env` (fill local-only values), then
   `docker compose -f infra/docker/compose.dev.yml --env-file .env up -d --wait`,
   `pnpm install`, `pnpm db:bootstrap && pnpm db:migrate`.
4. Gates: `pnpm lint && pnpm format:check && pnpm typecheck && pnpm deps:check && pnpm test &&
pnpm test:integration && pnpm build` (load `.env` first: `set -a; . ./.env; set +a`), plus
   `pnpm --filter @suntek/umbrella-api openapi` (no diff), `pnpm exec redocly lint docs/openapi/*.json`,
   `semgrep scan --config .semgrep --error`, `gitleaks`, `pnpm audit --audit-level=high`, Trivy, the
   Docker image + Playwright E2E and `scripts/dr/backup-restore-drill.sh`.
5. A migration that was never pushed may be edited; once pushed, only add new migrations
   (expand-and-contract). The runner rejects edited applied migrations by checksum.
