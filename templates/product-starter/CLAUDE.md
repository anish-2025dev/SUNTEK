# CLAUDE.md / AGENTS.md

This file is the authoritative engineering constitution for **__PRODUCT_NAME__** (`__PRODUCT_KEY__`), a product plane of the **Suntek Multi-Product SaaS Ecosystem**. Sections 1–8 are the ecosystem constitution, kept identical to `anish-2025dev/SUNTEK` (update both together); §9 holds the rules of this product. All human engineers and AI coding agents MUST follow these rules without exception.

---

## 1. Project Purpose & Canonical Architecture

Suntek is a **multi-tenant, multi-product B2B SaaS ecosystem** governed by a single **Umbrella Control Plane** and **Shared Identity/OIDC Platform (`ES256`)**, supporting both:

1. **First-Party Integrated SaaS Products** (e.g., `Suntek-HRS`, `HealthOS / Suntek-OPR`, and future Retail/Manufacturing apps) sharing a unified customer workspace shell with real-time entitlement enforcement.
2. **Standalone / External Apps** (desktop POS, mobile, external web apps) integrating via OIDC Authorization Code + PKCE (`S256`), signed short-lived Entitlement Leases, and HMAC-signed webhooks.

**Core Architectural Mandate:** Correctness, strict tenant & product blast-radius isolation, individual/org privacy, scalability before implementation, and automated proof via CI come **before** feature speed.

---

## 2. Modular Navigation Map (Read Before Touching Any Domain)

Do not read the entire repo or guess conventions. Always inspect the relevant specification before editing:

| Area                          | Canonical Reference                                                                  | Focus                                                                                   |
| :---------------------------- | :----------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------- |
| **Project Context & Status**  | `docs/PROJECT_CONTEXT.md`                                                            | What is built, decisions and reasons, module plan, how to resume                        |
| **Ecosystem Architecture**    | `anish-2025dev/SUNTEK`: `docs/architecture/V4_DIGEST.md`, `docs/adr/`, `docs/plans/` | V4 digest, ADR 0014 (product access), the product plan and its exit gates                |
| **Request pipeline & API**    | `apps/__short__-api/AGENTS.md`                                                             | Assertion → entitlement → access context → `withTenant`; `/_umbrella/*`; OpenAPI        |
| **Worker & events**           | `apps/__short__-worker/AGENTS.md`                                                          | `stream:umbrella-events` consumers, inbox dedupe, bounded loops                         |
| **Database, RLS & isolation** | `packages/__short__-db/AGENTS.md`                                                          | Roles `__short___owner`/`__short___app`/`__short___worker`, FORCE RLS, isolation matrix, migrations       |
| **Product UI & catalog**      | `packages/product-__short__-ui/AGENTS.md`                                                  | Shell mount contract, access catalog (permission keys and roles)                        |
| **Suntek SDK (vendored)**     | `vendor/suntek-sdk/SOURCE`                                                           | Pinned SUNTEK commit; refresh with SUNTEK `scripts/sdk/vendor.mjs`, never edit tarballs |

---

## 3. Mandatory Protocol BEFORE Changing Anything

Never jump straight into edits. Before creating or modifying any code, config, or schema, follow this 5-step sequence:

1. **Read Actual Code & Specs First:** Read `docs/architecture/`, relevant ADRs, `packages/contracts/`, and every file you intend to change. Never assume behavior from memory or filenames.
2. **Map Blast Radius:** Identify all callers, DB foreign keys, PostgreSQL RLS policies, Redis keys/streams, Outbox consumers, background workers, and UI bundles affected.
3. **Scalability & Performance Check (Mandatory Before Coding):** Explicitly verify and design for:
   - **Data Growth & Indexing:** Expected row growth and access paths. Every multi-tenant query MUST be backed by a composite index starting with `(organization_id, ...)` or `(product_id, organization_id, ...)`. Verify hot queries with `EXPLAIN ANALYZE`.
   - **Pagination:** Use **keyset (cursor) pagination** on all growing lists (`audit_events`, `patients`, `employees`, `invoices`, `outbox_events`). Deep `OFFSET` scans and unbounded `SELECT *` queries are forbidden.
   - **Lock & Transaction Duration:** Keep PostgreSQL transactions short. **NEVER hold row locks (`FOR UPDATE`) or open DB transactions across network I/O** (HTTP, Redis, Vault/HSM signing, S3/OCI uploads, SMS/WhatsApp, or webhooks).
   - **Primary Keys & Index Locality:** Use PostgreSQL 18 native **`uuidv7()`** (RFC 9562) on high-write time-ordered/append tables (`sessions`, `outbox_events`, `audit_events`, `subscription_history`, `payment_events`, `webhook_deliveries`) to prevent B-tree page splits.
   - **Backpressure & Bounded Execution:** Every outbound HTTP call, worker batch, queue consumer, and health check MUST define timeouts, bounded batch sizes, exponential backoff + jitter, circuit breakers, and dead-letter handling.
   - **N+1 & Pool Safety:** Eliminate N+1 queries; configure bounded PostgreSQL connection pools (`max` sized per container); never cache per-tenant PII in shared cross-tenant memory without tenant-scoped keys.
4. **Write Short Plan & Confirm Critical Changes:** Before coding anything touching authentication/cryptography, RLS/migrations, subscription states, billing/payroll math, or destructive lifecycle/purge jobs, list the exact files/migrations to change, rollback plan, and test plan, and confirm ambiguous business rules.
5. **Expand-and-Contract Migrations:** Database migrations MUST be forward-only and backward-compatible with the currently running API version (`add nullable / backfill / constraint NOT VALID -> VALIDATE CONSTRAINT / switch code / drop old`). Never run destructive drops or table-rewriting locks inline with live traffic.

---

## 4. Non-Negotiable Architecture, Security & Code Rules

### Isolation & Tenancy

- **Isolated Product Planes:** Umbrella (`umbrella_db`), Identity, `Suntek-HRS` (`hrs_db`), `HealthOS` (`opr_db`), and future products MUST keep separate PostgreSQL databases, separate DB credentials, separate API/worker runtimes, separate Redis ACL namespaces, and separate storage buckets/prefixes.
- **Zero Cross-Product Coupling:** Zero cross-DB foreign keys, zero cross-product SQL joins, zero direct imports between `products/*`. Cross-plane workflows communicate strictly via versioned HTTP (`mTLS` + signed assertions) or Outbox/Redis Streams contracts.
- **Zero-Bypass PostgreSQL RLS:** Every tenant-owned table MUST use `ENABLE + FORCE ROW LEVEL SECURITY` scoped by `organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid` via transaction-local `set_config(..., true)`. Runtime roles MUST be `NOSUPERUSER NOBYPASSRLS NOCREATEROLE` and MUST NOT own tables. **NEVER** create an `app.rls_bypass` GUC or session-level `SET`.
- **Least-Privilege Role Separation:** Tenant self-service queries (`umbrella_tenant_svc`, `suntek_app`) are strictly RLS-bound; Umbrella cross-org control tasks run under separate least-privilege control-plane DB roles (`umbrella_control_svc`, `umbrella_auth_svc`, `umbrella_worker_svc`) on non-PII tables only.

### Identity, Cryptography & Gateway Trust

- **HSM-Portable Cryptography (`ES256`):** Standardize on ECDSA P-256 (`ES256`) so private signing keys remain non-exportable inside **OCI Vault** and **Azure Key Vault (`EC-HSM`)**. Reject `alg=none` and algorithm substitution. Maintain overlap rotation (`kid`) in `/.well-known/jwks.json`.
- **Short-Lived Tokens & Authoritative Revocation:** Access tokens (`5–15m` TTL) MUST carry `iss`, `sub` (opaque), `aud`, `sid`, `jti`, `org_id`, `membership_version`, `iat`, `nbf`, `exp`. Redis `revoked:sid:*` TTL MUST exceed `max_access_ttl + clock_skew + safety_margin`.
- **RFC 9700 Multi-Tab Safe Refresh:** Pair browser Web Locks (`navigator.locks` + `BroadcastChannel`) single-flight coordination with server-side family rotation and replay revocation.
- **Gateway -> Downstream Trust:** Downstream APIs MUST verify mTLS caller identity + short-lived `ES256` assertion (`<= 30s`, `aud`, `jti` replay guard, method, path, body SHA-256) and strip client-supplied `X-Auth-*` headers.
- **No Sensitive Data in URLs:** Never place bearer tokens, invite secrets, OTPs, or PII in URL paths or query parameters (POST bodies or opaque headers only).
- **Identity vs Contact vs Patient:** Phone/email are mutable verified contact attributes, not immutable identities. Patient Portal (`apps/patient-portal-web`) has its own OIDC client, audience, cookie, and bundle — zero staff/admin UI code and never auto-merge patients by phone number alone.

### Entitlements, Outbox & Lifecycle

- **Single-Toggle ACID State Machine:** Subscriptions move atomically inside `SELECT ... FOR UPDATE` checking `expectedVersion` (`409 VERSION_CONFLICT`), writing `subscriptions` + `subscription_history` + `audit_events` + `outbox_events` in one transaction.
- **Fail-Closed Mutations & Worker Commits:** Stale/unreachable entitlement snapshots fail closed (`403`/`503`) on all mutating endpoints and background worker commits.
- **Non-Blocking Outbox & Redis Streams:** Outbox Relay leases batches with `FOR UPDATE SKIP LOCKED`, commits leases, publishes outside the DB transaction using `XADD stream:umbrella-events *` (never passing UUIDs as Stream IDs), moves exhausted poison events to `'dead'`, and relies on consumer `processed_events(consumer_name, event_id)` deduplication.
- **Legal Hold & Data Destruction:** `legal_hold = true` (or unreachable control-plane hold verification) unconditionally blocks `/_umbrella/lifecycle` purge.
- **Dynamic Telemetry Allow-List (Zero Hardcoded Product Enums):** Never hardcode product or metric enums in ingestion validators. Enforce `.strict()` finite non-negative integer structure and validate `(product_id, metric_key)` dynamically against `telemetry_metric_catalog`.

### Code Craft & Cloud Portability

- **Stack & Layering:** Strict TypeScript (`noImplicitAny`, `strictNullChecks`, `exactOptionalPropertyTypes`), Node `22 LTS`, React `19`, PostgreSQL `18`, Redis `7.4`/Valkey. Backend modules follow `routes (Zod schema) -> service (domain logic & transactions) -> repository (parameterized SQL)`.
- **Exact Money & Time:** Money MUST use `bigint` minor units (paise) or PostgreSQL `NUMERIC` (decimal/string in JS) — **zero floats**. Timestamps MUST use UTC `timestamptz`.
- **Cloud Adapter Isolation:** Domain code MUST use `IObjectStore`, `ISigner`, `ISecretProvider`, `IPaymentGateway`, and `IEventTransport`. Documented OCI Object Storage S3 quirks (`requestChecksumCalculation: "WHEN_REQUIRED"`, OCI native lifecycle policies, fixed CORS) stay encapsulated inside the adapter.
- **Standard Error Envelope:** All HTTP errors MUST return `{ error: { code, message, retryable, details }, requestId }`.

---

## 5. Mandatory Testing Policy (All Features, Zero Exceptions)

No feature, API route, worker, UI workflow, or bug fix is complete until all relevant tests below exist, run cleanly against real engines (not mocked security boundaries), and pass **after the final edit**:

1. **Unit Tests (`Vitest`):** Domain rules, state transitions, quota math, `BigInt` payroll/invoice math, signature & HMAC validation, telemetry PII blockers, Zod schemas.
2. **Migration, Trigger & Schema Tests (`PostgreSQL 18`):** Fresh migration run from scratch verifying constraints, `uuidv7()` keys, append-only triggers (`subscription_history`, `audit_events`, `payment_events`, `legal_hold_history`, published `product_agreements`), `guard_last_active_owner`, and zero cross-product FKs.
3. **Tenant Isolation / RLS Negative Tests (Every Tenant Module):** Test Tenant A vs Tenant B for `SELECT`, `INSERT`, `UPDATE`, `DELETE`, cross-tenant composite FK rejection, missing `app.current_organization_id` fail-closed behavior, and connection pool reuse hygiene.
4. **Concurrency & Idempotency Tests (Parallel `Promise.all`):** Parallel subscription toggles with same `expectedVersion` (`200` + `409`), quota contention (`organization_quota_counters`), atomic OTP attempt cap/lockout, duplicate outbox/webhook `event_id` idempotency, and concurrent refresh rotation.
5. **Contract & Security Integration Tests (`Testcontainers` / Ephemeral PG+Redis+MinIO):** OpenAPI `3.1` validation, forged `X-Auth-*` rejection, OIDC PKCE `S256` validation, webhook signature/timestamp replay (`±300s`), `/_umbrella/*` plugin compliance, and break-glass grant expiry/revocation.
6. **Failure-Mode / Chaos Tests:** Simulate Redis outage (mutations fail closed, outbox accumulates cleanly), DLQ after retries, expired offline lease locking, `legal_hold = true` purge refusal, and shutting down `suntek-hrs` with `0%` error impact on `HealthOS` / `Umbrella`.
7. **End-to-End Tests (`Playwright`):** Critical paths across `umbrella-console-web`, `workspace-shell-web`, and isolated `patient-portal-web` (onboarding -> invite -> agreement gate -> workspace -> `read_only`/`suspended` UI & API lock -> session revocation).
8. **Bug-Fix First Rule:** For every bug, write a failing regression test first that reproduces the bug, then fix the code and prove the test passes.

---

## 6. Mandatory Git Workflow & GitHub Actions CI/CD

### Git Branching Rule

- **Branch Strategy:** `feature/*` or `fix/*` -> `dev` -> `main` (PR only).
- **HARD RULE — PR BASE IS ALWAYS `dev`, NEVER `main`:** Every feature/fix PR MUST specify `--base dev` (`gh pr create --base dev ...`). Direct pushes to `main` are blocked; `main` receives only promoted release PRs from `dev` after staging verification.
- **Conventional Commits Required:** `feat(scope): ...`, `fix(scope): ...`, `perf(scope): ...`, `security(scope): ...`, `migration(scope): ...`, `test(scope): ...`, `ci(scope): ...`.

### Mandatory GitHub Actions Pipeline (`.github/workflows/ci.yml`)

No PR may merge to `dev` or `main` unless ALL 7 GitHub Actions gates pass cleanly (`branch protection` enforced):

1. **`lint-format-typecheck`**: ESLint, Prettier `--check`, `tsc --noEmit`, dependency boundary check (banning cross-product or cyclic imports).
2. **`unit-and-contracts`**: Full unit suite + OpenAPI `3.1` / manifest schema / event contract validation.
3. **`db-migrations-and-rls`**: Clean `postgres:18` container; run all migrations; assert `FORCE ROW LEVEL SECURITY` on all tenant tables; run triggers & cross-tenant RLS negative suite.
4. **`integration-and-concurrency`**: Clean Postgres `18` + Redis `7.4` + MinIO; run parallel race/idempotency tests, outbox/webhook DLQ tests, and fail-closed entitlement outage tests.
5. **`security-and-supply-chain`**: `gitleaks` secret scan, `Semgrep` custom SAST rules (blocking raw SQL interpolation, float money, `app.rls_bypass`, client `X-Auth-*` trust, raw URL tokens), `pnpm audit --audit-level=high`, `Trivy` container scan, and SBOM generation.
6. **`e2e-playwright`**: Boot full stack in CI and run Playwright multi-tenant & portal-isolation acceptance suite (artifacts archived on failure).
7. **`multiarch-build-and-dr-drill`**: Build `linux/amd64,linux/arm64` Docker images cleanly; verify adapter conformance (`MinIO` / OCI / Azure emulators) and run backup (`pg_dump` + `age` encryption) -> restore verification drill.

**Parity Rule:** When running checks locally before pushing, pass the exact `--all` / workspace-wide flags used in `ci.yml`. Never run a narrowed subset and report a full pass.

---

## 7. Anti-Patterns Strictly Prohibited

- Holding PostgreSQL transactions or row locks open while making network/Redis/Vault/HTTP calls.
- Using JavaScript `number` / float for money or local server timezone instead of UTC `timestamptz`.
- Introducing cross-product imports, shared product DB schemas, or hardcoded product enums in Umbrella code.
- Adding runtime `app.rls_bypass` flags, `BYPASSRLS` app DB credentials, or UI-only access controls.
- Putting tokens, invites, secrets, or PII in URL paths, query strings, logs, or telemetry dimensions.
- Skipping tests, weakening assertions, adding `eslint-disable` without ADR/justification, or pushing unreviewed hotfixes.
- Executing untrusted third-party/contributor scripts with ambient network or GitHub credentials.

---

## 8. Self-Learning Loop & Definition of Done

### Definition of Done

A task is complete ONLY when:

1. Scalability impact, error handling, observability (`traceId` / redacted structured logs), and rollback path are verified.
2. New/updated automated tests cover happy paths, edge cases, tenant RLS, concurrency, and failure modes — and were executed and observed passing after the final edit.
3. All GitHub Actions parity checks pass cleanly (`lint`, `format:check`, `typecheck`, `test`, `test:integration`, `build`).
4. Related docs, `.env.example` placeholders, OpenAPI specs, or ADRs are updated cleanly (never commit real secrets).

### Self-Learning Rule

Whenever the user corrects you, or you catch a subtle bug or assumption failure: **before moving on, append a concise one-line preventive rule under `

---

## 9. __PRODUCT_NAME__ Product Rules

- **Plane boundaries:** __SHORT__ owns `__short___db` (schema `__short__`), the `__short__` Valkey ACL user (`jti:__PRODUCT_KEY__:*`, `ent:__PRODUCT_KEY__:*`, `access:__PRODUCT_KEY__:*`, read/consume-only on `stream:umbrella-events`), the bucket prefix `__short__/`, and the `__short__-api` / `__short__-worker` runtimes. It talks to Umbrella only through the internal API with its own ES256 peer key (`urn:suntek:service:__PRODUCT_KEY__`) and through the event stream. Never import another product, never read Umbrella's database, never call identity directly.
- **Every request runs the pipeline:** gateway assertion (audience `__PRODUCT_KEY__-api`, single use) → entitlement guard (risk by method) → access context (`membership_version`) → `withTenant(db, organizationId, …)`. Authorization uses `requirePermission(access, key, branchId?)` in the service layer; UI hiding is never enough. `/_umbrella/*` accepts Umbrella's assertion only.
- **Branch scope:** branch-scoped users never see organization-wide (branchless) records; list queries apply `branchScope()` in SQL, not in memory. Branches are Umbrella's: __SHORT__ references them through the `branch_refs` projection (no cross-database FK).
- **Money and time:** money is `bigint` minor units end to end (no floats, no `Number()` on amounts); timestamps are UTC `timestamptz`.
- **Long work runs in the worker:** request handlers keep transactions short; batch calculations, document rendering and object-store uploads run in bounded worker batches after commit.
- **Legacy port rule:** behaviour from a legacy system is ported as failing regression tests first, then implemented in this architecture. File and line references to private legacy code never appear in the public SUNTEK repository.
- **Access catalog:** permission keys are append-only (retire, never rename); every new key ships with its role mapping in `packages/product-__short__-ui/src/access-catalog.ts` and a test.
- **Isolation matrix:** every new tenant table gets a fixture in `packages/__short__-db/src/isolation.ts` in the same change; the matrix test fails otherwise.

---

## Lessons

- Never use `Ed25519`/`EdDSA` for KMS/Vault-backed JWT signing when targeting Azure Key Vault or OCI Vault: neither managed Vault natively supports `Ed25519`; standardize on `ES256` (`ECDSA P-256`).
- Never pass a random UUID as a Redis Streams `XADD` message ID: Streams require monotonic `<ms>-<seq>` or `*`; let Redis assign `*` and deduplicate consumers using `event_id` in `processed_events`.
- Never require a per-tab client `op_id` for refresh rotation without browser `navigator.locks` + `BroadcastChannel` single-flight coordination, or concurrent open tabs will false-trigger token-family revocation.
- Never load `pgcrypto` or define duplicate unique columns (`UNIQUE(id, id)`) in PostgreSQL 18: use built-in `uuidv7()` for event/audit/session tables and `gen_random_uuid()` for entities.
- Never place custom extension fields (like `source` or `attribution`) inside strict runtime manifests when a tool/validator rejects unknown keys; isolate metadata in dedicated sidecars or schemas.
- Never verify partial or mocked test runs as full passes: run the exact CI command and flags locally after the final edit.
- Never assume MinIO images are pullable for dev/CI: community images were withdrawn; use SeaweedFS S3 behind `IObjectStore` (ADR 0008).
- Never pick TypeScript 7 (native) while `typescript-eslint` peers require `<6.1`; check peer ranges before bumping the compiler.
- Never ship `npm`/`corepack` or a package manager in runtime images; use distroless non-root runtimes and scan with Trivy `--ignore-unfixed`.
- Never let integration tests rotate cluster-global role passwords: reuse configured passwords so dev/E2E databases on the same server keep working.
- Never let an FK violation on a tenant-scoped bookkeeping insert (idempotency record) surface as a 400: an unknown tenant must be a 404, so map it at the insert site.
- Never write `string_agg(... order by 1)` expecting column order: inside an aggregate `1` is a constant, so ordering is arbitrary; order by explicit columns.
- Never let an OIDC `/authorize` (or any token-minting path) skip a policy the interactive path enforces (MFA, org status): share one check and test each issuing path against it.
- Never merge `set-cookie` values manually in Fastify: `reply.header('set-cookie', v)` already appends, so re-sending the previous list duplicates cookies; assert exact Set-Cookie counts in tests.
- Never test path-traversal defences with `inject()` or `fetch()`: both normalise `..` segments first; send raw request lines over a real socket (`node:http`).
- Never write a URL check regex whose path part allows `#` or `@` when the rule forbids fragments/credentials: exclude those characters in every segment and test each forbidden form.
- Never re-send `$` as the XREAD id on every poll: pin it to the last concrete entry id once, or entries added between polls are silently skipped.
- Never mix IPv4 and IPv6 subnets in one Node `BlockList` for SSRF checks: IPv4 queries also match IPv6 rules (e.g. `::ffff:0:0/96` blocks every IPv4); use one list per family.
- Never verify lint/typecheck with stale `dist/` folders present: CI lints before building, so run gates after `rm -rf packages/*/dist` and give every tsconfig that imports workspace packages `customConditions: ["@suntek/source"]`.
- Never lock a parent row `FOR UPDATE` in a transaction that already inserted a child referencing it (FK takes `FOR KEY SHARE`): the upgrade deadlocks concurrent callers; use `FOR NO KEY UPDATE` unless the key itself changes.
- Never add a SeaweedFS bucket in dev/CI without volume headroom: each bucket is a collection that grows 7 volumes on first write, so `-volume.max` must cover every bucket or PutObject fails with InternalError.
- Never pass a `Uint8Array` of unknown buffer type to WebCrypto or `Blob` under TS 5.9+: create it from `new ArrayBuffer(n)` and type it `Uint8Array<ArrayBuffer>`.
- Never debug local E2E failures against stale stacks: run `pnpm db:migrate` and rebuild the service images (with the proxy CA build secret) before booting.
- Never write realistic-looking fake secrets in tests (gitleaks scans history): build fakes at runtime with low entropy, e.g. `'i'.repeat(40)`.
- Never pipe a test run through `grep` inside an `&&` chain: the chain continues on failure; check the runner's own exit code before committing.
- Never let a FORCE-RLS table's view owner rely on ownership: under `FORCE ROW LEVEL SECURITY` the owner is filtered too, so a security-barrier view needs an owner policy bound to the same transaction-local tenant GUC.
- Never check `expectedVersion` before authorization: a 409 with `currentVersion` leaks state to callers without rights; authorize first, then compare versions.
- Never ship a sign-in flow whose prerequisite (e.g. an organization login code) nothing can set: trace every input of a new auth path back to a real API or UI that produces it, and cover it end to end.
- Never key a permission cache only by the caller's token claims (e.g. `membership_version` from the token): a stale token keeps hitting its own entry after a revoke; also consume the change event and refuse versions below the latest known one.
- Never share a Redis connection between blocking stream reads (`XREAD`/`XREADGROUP BLOCK`) and health probes or other commands: commands queue behind the block; give blocking readers a dedicated client.
- Never rely on dependency-cruiser path rules alone: an import that does not resolve is not checked, so keep a `couldNotResolve` rule and probe each boundary with a deliberate violation.
- Never run a blanket token substitution over a file that embeds shared verbatim text (the constitution): splice shared sections in unchanged and test them against the source.
- Never build tenant access as operator-run or as "admin sees everything": each company manages its own access (custom roles, per-person permissions, company-wide or branch access managers appointed by the owner or an Umbrella operator), and access-manager or `is_admin` status never grants product permissions (`docs/plans/sprint-5-access-delegation.md`).
- Never change the root constitution or its lessons without mirroring them into `templates/product-starter/CLAUDE.md`: the scaffold test keeps the two identical.
