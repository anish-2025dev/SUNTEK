# Sprint 5.0 and 5a: product enablement (SUNTEK) and the `suntek-hrs` repository (analysis and plan)

Status: planned (2026-12-03).

Sources:

- V4 §4 (product modes), §6–§9 (RLS, identity, gateway trust) and §13 (sprint 5).
- Stage table `architecture/ECOSYSTEM_MULTI_REPO_PLAN.md` §5. **Sprint 5a exit gates:**
  - Payroll golden files are exact.
  - The tenant isolation matrix shows 0 leaks.
- Feature floor (S2) §3: HRS items and backlog items **P0A-01..P0A-04, P0A-07, P0A-10, P0A-11**.
  They are ported as regression tests first.
- Owner answers:
  - **R-1:** the private repositories `anish-2025dev/suntek-hrs` and `anish-2025dev/suntek-healthos` are created when their sprint starts.
  - **R-5:** grace periods.
  - **Q-8:** TOTP MFA for privileged roles.
  - **SDK:** distributed through GitHub Packages.
- Legacy business rules:
  - `anish-2025dev/Health-OPR` (private). This repository is public, so file and line references stay in the private repositories.
  - Ported modules start from branch `demo2`, read only (`git show`). `demo2` carries later claim, loan and employee fixes than `main`.

## 1. Gap analysis: what a product needs from SUNTEK that does not exist yet

Sprint 4 gave the shell a workspace and the console a catalog. A product plane still cannot serve one request
end to end:

| #   | Gap                                                                                                                                                                                                                        | Why it blocks HRS                                                                                         |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| G1  | The gateway routes only `identity` and `umbrella` (`routes-table.ts`).                                                                                                                                                     | The shell cannot reach `hrs-api` with a signed assertion.                                                 |
| G2  | There is no product **permission catalog** or system-role template. `umbrella.permissions` is global and empty for products.                                                                                               | HRS has 25+ permission keys (payroll approve/pay split, owner-only approve) that must be granted per org. |
| G3  | There is no **access-context resolve** for products. Tokens deliberately carry no permission arrays (V4 §8).                                                                                                               | `hrs-api` cannot authorize requests or apply branch scope.                                                |
| G4  | Tenants cannot manage **members, invites, product roles or branches**. Only the operator creates an org and its owner invite, and invites are email-only.                                                                  | HR managers, payroll managers and employee self-service logins (phone OTP) cannot exist.                  |
| G5  | Umbrella emits no **branch events**.                                                                                                                                                                                       | HRS needs a local branch projection for its FKs and branch-scope checks, with no cross-DB FK.             |
| G6  | There is no product template, and the SDK is **not consumable** cross-repo: it is published only from `main` (an owner promotion), and installing from GitHub Packages needs package access granted to the new repository. | `suntek-hrs` cannot install `@suntek/*`.                                                                  |

## 2. Decisions (safest reversible defaults; logged in PROJECT_CONTEXT §7)

| #   | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A1  | **SDK until published: vendored tarballs.**<br>- `scripts/sdk/vendor.mjs` packs the SDK at a pinned SUNTEK commit into `vendor/suntek-sdk/*.tgz`.<br>- It also writes `vendor/suntek-sdk/SHA256SUMS` and `SOURCE` (commit SHA).<br>- Product repos depend on `file:` tarballs aliased to `@suntek/*` and CI verifies the checksums.<br>- Switching to the registry later changes only the dependency specifiers, after (1) the owner promotes `dev` → `main` and runs _Publish SDK_, and (2) grants the product repos read access to the packages.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| A2  | **Product RBAC stays in umbrella (V4 §4).**<br>- A product declares its permission keys and system role templates in a **product access catalog**: JSON validated by a strict schema in `@suntek/contracts`, uploaded by an operator and stored append-only like manifests.<br>- On activation, umbrella upserts `umbrella.permissions` (namespaced `<productKey>:<perm>`) and materializes the system roles in every org subscribed to the product.<br>- Activation is idempotent and runs again on subscription to a new org.<br>- Owner-only permissions are flagged in the catalog and are only grantable to owners.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| A3  | **Access-context resolve.**<br>- Endpoint: `POST /_internal/v1/access/resolve {orgId, membershipId, membershipVersion}`. Peer mTLS + assertion; the product key comes from the peer identity, never from the body.<br>- Returns `{membershipId, membershipVersion, isOwner, status, roles:[{roleKey, branchId\|null}], permissions:[{key, branchIds:null\|uuid[]}]}`.<br>- **`@suntek/access-context`** (new SDK) caches it in the product's Valkey under `access:{org}:{membership}:{membershipVersion}` (TTL 120 s). Any role change bumps `membership_version`, so stale entries are never read.<br>- When umbrella is unreachable: reads use a cached entry for the same version (R-5 grace); `low`/`high` mutations fail closed (503).                                                                                                                                                                                                                                                                                                                                                      |
| A4  | **Gateway product routes are data, not code.**<br>- `PRODUCT_ROUTES` (JSON env) is a list of `{productKey, upstream}`.<br>- `/v1/p/{productKey}/…` is protected with shell token audience and assertion audience `{productKey}-api`; required claims are `sid`, `org_id`, `membership_version`.<br>- Unknown product keys get 404. The prefix is stripped, so products serve `/v1/…`.<br>- Entitlements are enforced by the product's `entitlement-guard`, not the gateway, so a product being down never blocks other routes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| A5  | **Tenant member admin (`/v1/me/org/*`, owners and admins with MFA).**<br>- Branches: CRUD with `version`.<br>- Members: list with keyset pagination.<br>- Email invites (existing token flow; roles are granted once the member has joined).<br>- **Phone members** (employees): the admin provisions the member directly. An identity is created or found by phone lookup hash through a narrow `security definer` function, and the membership starts `invited`. The first OTP sign-in to the org activates it, which proves possession of the phone. No invite secret is ever sent by SMS. Roles can be granted while the member is `invited`.<br>- Org admins: a new `is_admin` membership flag. Admins and `mfa_required` roles require TOTP sign-in.<br>- Product role grants: branch-scoped or org-wide, with an expiry.<br>- Revoke. Every role or privilege change bumps `membership_version` through **database triggers**; removal or suspension also revokes the member's sessions.<br>- Owner-only roles need an owner. Admins cannot change other admins (S2 P0A-10 / demo2 rule). |
| A6  | **Branch projection.** `branch.created/updated/closed` outbox events go to Streams. Products keep `branch_refs(organization_id, branch_id, status, version)`, upserted by a consumer (`processed_events` dedupe) and by resolve-on-miss through an internal `GET /_internal/v1/orgs/{orgId}/branches` (keyset). An event that arrives out of order is ignored when its `version` is lower.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| A7  | **Employee self-service login.**<br>- An HRS employee record links to an umbrella `membership_id` (nullable, unique per org).<br>- "Enable self-service" in HRS calls umbrella `POST /_internal/v1/members/invite` (peer-authenticated) with the employee's phone and the `hrs:employee` system role. The call is made after the HRS transaction commits, via HRS's outbox, never inside a transaction.<br>- Umbrella answers with `member.invited` / `member.joined` events that HRS consumes to set the link.<br>- Employees sign in with phone OTP (identity already supports it).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| A8  | **Golden files without an adviser.**<br>- Payroll golden files are hand-computed worked examples covering the S2 P0A-04 scenarios. Every figure is derived in the fixture's comments and cross-checked against the legacy engine.<br>- Where the legacy engine is wrong (the `not_employed` LOP bug, V4 §12), the golden file follows the rule, not the engine.<br>- They are marked `adviser_verified: false` until the owner's adviser signs off. That sign-off is an open question for the owner, not a blocker.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| A9  | **Payroll approval** stays owner-only with an MFA-verified session, and preparation and payment are separate permissions (legacy rule, S2 FR-08). Branch-scoped users never see org-wide runs (S2 Q-3 / P0A-01), and org-wide and branch runs for one month are mutually exclusive under an advisory lock with a DB guard (P0A-03).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

## 3. Stages and PRs

Each PR passes all 7 CI gates of its own repository before merge into `dev`.

### 5.0 SUNTEK: product enablement (`feature/sprint-5-0-product-enablement`)

| #   | Deliverable                                                                                                                                                                                                                       | Tests                                                                                                                                                              |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P1  | Migration 0010:<br>- `product_access_catalogs` (append-only), plus `products.active_access_catalog_id`.<br>- Phone invite hash column.<br>- `branches.version`.<br>- `membership_roles.version` bookkeeping.<br>- Grants and RLS. | Schema test from scratch, append-only trigger, FORCE RLS, tenant negatives.                                                                                        |
| P2  | Operator API: upload, list and activate access catalogs (strict schema in `@suntek/contracts`); materialize system roles per subscribed org; console page.                                                                        | Unit (schema, namespacing, owner-only flags); integration (idempotent activation, new subscription gets roles, concurrent activation).                             |
| P3  | `/v1/me/org/*`: branches, members, invites (email/phone), role grants and revokes. Owner or admin with an MFA session; `expectedVersion` on every update; audit + outbox.                                                         | RLS A vs B, admin-cannot-touch-admin, owner-only roles, parallel grants (`200` + `409`), session revocation on privilege reduction, phone never logged or in URLs. |
| P4  | `/_internal/v1/access/resolve`, `/_internal/v1/orgs/{orgId}/branches` and `/_internal/v1/members/invite` (peer-authenticated, product key from the peer).                                                                         | Wrong peer, wrong org, revoked member, version mismatch, expired grants excluded.                                                                                  |
| P5  | `@suntek/access-context` SDK: Fastify hook, Valkey cache, fail-closed policy by risk class; branch-scope helpers.                                                                                                                 | Unit; integration with Valkey down (reads in grace, mutations 503); cache key includes `membershipVersion`.                                                        |
| P6  | Gateway `PRODUCT_ROUTES`; branch events; `scripts/sdk/vendor.mjs`; `templates/product-starter/` (the files a product repo copies: CLAUDE.md product section, CI, compose, Dockerfile, eslint boundaries).                         | Gateway: unknown product 404, `X-Auth-*` stripped, assertion `aud` per product, forged prefix. Vendor checksums reproducible.                                      |
| P7  | Shell: an **Organization** area for owners and admins (branches, members, invites, roles) using the console component patterns.                                                                                                   | Vitest (jsdom) + Playwright: owner invites by phone, grants an HRS role, the member's next request sees the new permission.                                        |

**5.0 progress (2026-12-03).** P1–P7 implemented on `feature/sprint-5-0-product-enablement` (ADR 0014).
Changes from this plan, found while building:

- P1/P3: email/phone "invites" became **direct phone provisioning** (membership `invited` until the first
  OTP sign-in) because SMS invite secrets were unnecessary risk. Email invites keep the existing token flow.
- P3: owners and admins also manage the organization's **company code**. Employee OTP sign-in needs it,
  and nothing could set it before. `GET /v1/me/org/products` lists grantable products in any
  integration mode.
- P4: the peer endpoint is `/_internal/v1/members/provision` (idempotent by correlation id).
- P5: the L2 cache is an interface (`TtlCache` from redis-kit fits); L2 outages are treated as misses
  (unit-tested). The resolver has no Valkey dependency of its own.
- P6: `templates/product-starter/` moves to 5a-0, where it is proven by bootstrapping suntek-hrs from it.
- P7: the Playwright journey uses a loopback SMS sink (identity-api `SMS_PROVIDER=sink`, development
  and test only) and a stub product API built only from the SDK, behind `PRODUCT_ROUTES`.

### 5a SUNTEK-HRS (new private repository `anish-2025dev/suntek-hrs`)

| PR   | Scope                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Exit evidence                                                                                               |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 5a-0 | **Bootstrap:**<br>- `main` and `dev`; CLAUDE.md (constitution + HRS rules), AGENTS.md, `docs/PROJECT_CONTEXT.md`.<br>- pnpm workspace: `apps/hrs-api`, `apps/hrs-worker`, `packages/hrs-db` (migrations, `hrs_db`, role `suntek_app`), `packages/product-hrs-ui`.<br>- Vendored SDK; `compose.dev.yml`; the 7 CI gates.<br>- Request pipeline: assertion verify → entitlement guard → access context → tenant transaction. `/_umbrella/health`; `branch_refs` consumer; isolation-matrix harness. | All 7 gates green; forged `X-Auth-*` rejected; missing org GUC fails closed.                                |
| 5a-1 | Organization structure (departments, designations, shifts, holidays) and employees: CRUD, CSV import with formula-injection guard, reporting lines, profile update requests, self-service link (A7).                                                                                                                                                                                                                                                                                              | Isolation matrix rows; keyset lists; import idempotency.                                                    |
| 5a-2 | Attendance:<br>- Policies, device registration, punches with geofence and OTP (atomic attempt cap), day calculation, regularizations, shift change requests.<br>- Worker for day closing.                                                                                                                                                                                                                                                                                                         | Geofence edge cases; parallel OTP → one code; day calc parity tests.                                        |
| 5a-3 | Leave: types, balances and adjustments, requests, approvers, decide/request-info/cancel with **lock-before-read** (P0A-07).                                                                                                                                                                                                                                                                                                                                                                       | Parallel approvals → one 200 and one 409; balance math tests ported.                                        |
| 5a-4 | Payroll and statutory:<br>- Components, structures, policies, settings, runs, adjustments, lock, payslip PDF (object store), statutory rules and CSV.<br>- `bigint` paise only.<br>- Branch scope (P0A-01/02) and run overlap guard (P0A-03).                                                                                                                                                                                                                                                     | **Golden files exact (A8)**; payroll approve needs owner + MFA; overlap race test.                          |
| 5a-5 | Claims, loans and repayments, attachments (object store, magic-byte checks); employee messages and tasks with reminders (worker); branch scope for messages and branchless tasks (P0A-11).                                                                                                                                                                                                                                                                                                        | Claim and loan math tests ported; finance disburse-only role; isolation rows.                               |
| 5a-6 | `product-hrs-ui`: the HRS pages mounted by the shell through `suntekShell.register`, the manifest and access catalog produced by CI, and Playwright against an ecosystem compose (SUNTEK images by digest + HRS).                                                                                                                                                                                                                                                                                 | Shell loads HRS only when entitled; HRS down → shell and umbrella unaffected; **isolation matrix 0 leaks**. |

### 5A SUNTEK: company-managed access (owner decision 2026-12-05; after 5a-4, before 5a-5)

Plan: `docs/plans/sprint-5-access-delegation.md` (slices A-1 to A-3). It **supersedes ADR 0014 §5**
where the two differ. Binding for all work from now on, including 5a-4 and later products:

- Each company manages its own access in its workspace. Suntek operators never grant product
  permissions to a company's people. They only appoint **access managers**, by user id or verified
  email; the owner can appoint them too.
- An access manager manages members, roles and grants and **sees no product data** unless a role
  gives it. Never treat `is_admin` or access-manager status as holding product permissions.
- Access managers are company-wide or limited to chosen branches. They never grant to themselves,
  appoint other access managers, or (on branches) grant `sensitive` permissions.
- Companies build **custom roles** and tick **per-person permissions** (stored as a personal role).
  A person may hold any number of roles, each organization-wide or per branch, with optional expiry.
- Products keep enforcing with `requirePermission` on keys from their catalog. Never add product-side
  role names, admin shortcuts or hard-coded "who may see" lists. Mark salary-like keys `sensitive`
  in the catalog.

## 4. Scalability and failure design

- **Indexes:** every HRS tenant table has a composite index starting `(organization_id, …)` on its access path.
  Lists (employees, attendance days, leave requests, payroll items, claims, audit) use keyset pagination.
  The heaviest growth is attendance: punches and days at about 30 rows per employee per month.
  - Punches use `uuidv7()` keys.
  - `attendance_days` has its primary key on `(organization_id, employee_id, day)`.
- **Payroll calculation** for a run runs in bounded batches of 200 employees, each batch a short transaction.
  - The run row carries status and version.
  - PDF generation and object-store uploads happen in the worker after commit, never inside a transaction.
- **Outbound calls** (umbrella resolve, SMS, object store) have timeouts and bounded retries with jitter and use
  circuit breakers from `http-kit`. Mutations fail closed on a stale entitlement or access context.
- **Product blast radius:** HRS has its own database, Valkey ACL user (`hrs`), bucket prefix `hrs/`, API and
  worker. An HRS outage leaves the shell and umbrella working. That is already proven for a stub product in
  Sprint 4 and is re-proven with the real product in 5a-6.

## 5. Rollback

- **5.0:** expand-only migration (new tables and nullable columns); every feature sits behind data. With no
  catalog activated and no `PRODUCT_ROUTES`, behaviour is identical to Sprint 4.
- **5a:** an isolated repository and database. Not deploying HRS, or deactivating its manifest, removes it from
  the shell without touching other planes.

## 6. Owner follow-ups (non-blocking)

1. Promote `dev` → `main` and run **Publish SDK**, then grant `suntek-hrs` and `suntek-healthos` read access to
   the `@anish-2025dev/suntek-*` packages (A1).
2. Have the payroll adviser verify the golden files (A8).

## 7. 5a-0 execution plan (2026-12-03, saved before building)

5.0 merged into `dev` (PR #9). 5a-0 has two halves, built together so the template is proven by a real bootstrap.

**Blocker found:** this session's GitHub integration cannot create repositories (`POST /user/repos` → 403
"Resource not accessible by integration"). The owner creates the empty private repository
`anish-2025dev/suntek-hrs` and enables it for Claude; until then the bootstrap is built and verified locally and
pushed as soon as access exists.

### 7.1 SUNTEK `feature/sprint-5a-0-product-starter`

| #   | Deliverable                                                                                                                                                                                                                                                                                                                 | Tests                                                                                                                      |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| T1  | SDK: add `db-migrate` and `worker-kit` to the packed SDK (products need the forward-only migrator and the bounded polling loop + health server; neither has workspace dependencies).                                                                                                                                        | `pack.mjs` checks; vendor reproducibility step.                                                                            |
| T2  | `@suntek/contracts`: `productHealth` (`GET /_umbrella/health` response: `status`, `productKey`, `version`, bounded `checks[]`, no PII) and `productRuntimeConfig` helpers shared by products.                                                                                                                               | Unit: strict schema, unknown keys rejected.                                                                                |
| T3  | `templates/product-starter/`: the files a product repository copies — CLAUDE.md (constitution + product section placeholder), AGENTS.md, PROJECT_CONTEXT skeleton, `.github/workflows/ci.yml` (the 7 gates), `compose.dev.yml`, Dockerfile, eslint/prettier/tsconfig/depcruise, `.env.example`, `scripts/verify-vendor.sh`. | —                                                                                                                          |
| T4  | `scripts/product/scaffold.mjs <dir> --key <productKey> --name <display> --db <db_name>`: copies the template, substitutes placeholders, refuses a non-empty target and invalid keys.                                                                                                                                        | Unit test + CI step: scaffold into a temp dir, assert no placeholder survives and the key/db validation rejects bad input. |

### 7.2 `suntek-hrs` (private) 5a-0

- Scaffolded from the template; SDK vendored from the merged SUNTEK commit (re-vendored after T1–T4 merge).
- `packages/hrs-db`: migrations `0001` roles (`suntek_app` NOSUPERUSER NOBYPASSRLS, not owner), `branch_refs`,
  `processed_events`, `outbox_events` (uuidv7), FORCE RLS on tenant tables, append-only triggers.
- `apps/hrs-api`: Fastify via `createServiceApp`; pipeline assertion verify (audience `suntek-hrs-api`, replay
  guard in Valkey) → entitlement guard (risk by method) → access context (`@suntek/access-context`) → `withTenant`;
  `/_umbrella/health` (peer assertion only); `GET /v1/me/access`.
- `apps/hrs-worker`: `branch_refs` consumer on `stream:umbrella-events` (version-ordered upsert, `processed_events`
  dedupe, poison → dead letter) and `member_changed`/catalog events → access cache supersede via Valkey pub/sub.
- `packages/product-hrs-ui`: empty mount module + manifest/catalog generator (pages arrive in 5a-6).
- `tests/isolation`: the isolation-matrix harness (table list from `pg_class` with FORCE RLS asserted; tenant A vs
  B select/insert/update/delete per table, missing GUC fails closed, pool reuse hygiene).
- Umbrella dependencies in integration tests are contract stubs that verify real ES256 peer assertions (the
  security boundary itself is never mocked). The ecosystem compose with real SUNTEK images arrives in 5a-6.

Exit: all 7 gates green in both repositories; forged `X-Auth-*` and forged/expired/replayed assertions rejected;
missing org GUC fails closed; isolation matrix 0 leaks for the bootstrap tables.

### 7.3 Progress and deviations (2026-12-03)

- **suntek-hrs built locally** (`main`, `dev`, `feature/5a-0-bootstrap`): full parity green (lint, format, typecheck,
  depcruise, 10 unit, 31 integration against PG 18 + Valkey, build, 2 Playwright against the real images, DR drill,
  semgrep, gitleaks, Trivy fs + images, pnpm audit). Push waits for the owner to create the repository.
- Deviations from §7.2, each the safer choice: roles are `hrs_owner` / `hrs_app` / `hrs_worker` (roles are
  cluster-global, so product-prefixed roles keep credentials per plane); no product `outbox_events` until a module
  emits events; access-cache invalidation reads `stream:umbrella-events` (no pub/sub); `scripts/verify-vendor.mjs`
  (plain Node) replaces the shell script because image builds have no shell tools.
- **T3/T4 shipped as one proven unit.** `templates/product-starter/` is the HRS bootstrap with every product value
  tokenized (`__PRODUCT_KEY__`, `__PRODUCT_NAME__`, `__short__`/`__SHORT__`/`__Short__`, host and service ports,
  `__DATE__`). `scaffold.mjs` takes `--key --name --short --pg-port --valkey-port --api-port` (the database name is
  derived from `--short`, replacing `--db`), refuses reserved names, port collisions and non-empty targets, writes
  nothing if any token would survive, and formats the result with the product's Prettier config.
- Proof: scaffolding with the HRS values reproduces the HRS repository byte for byte apart from documentation and
  plan references; CI scaffolds a throwaway product, vendors the SDK, installs and runs its lint, format, typecheck,
  depcruise, unit and build gates. A fresh product (`rtl`) also passed its 31 integration tests locally.
- `vendor.mjs` now syncs the `@suntek/*` entries of the product's `pnpm.overrides` (it previously left that manual).
- Found while building: blocking stream reads must own their Valkey connection (HRS worker readiness returned
  503; the same pattern made the webhook-dispatcher's readiness wait up to the 2 s block, now fixed with a
  regression test); depcruise needs a `couldNotResolve` rule (added here too).
