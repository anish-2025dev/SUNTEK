# Sprint 4: operator console and staff workspace shell (analysis and plan)

Status: planned (2026-12-03). Delivered as two PRs into `dev`, each passing all 7 CI gates on its own:

- **4a** `feature/sprint-4a-control-plane-apis`: the control-plane and `/v1/me` APIs the UIs need.
- **4b** `feature/sprint-4b-console-shell-web`: `packages/ui`, `apps/umbrella-console-web`,
  `apps/workspace-shell-web`, the Caddy edge and the Playwright suite.

Sources:

- V4 §3–§5, §9 and §13 (sprint 4: console UI, onboarding, toggle UI, agreements and owner sign-off).
- Stage table `architecture/ECOSYSTEM_MULTI_REPO_PLAN.md` §5, Sprint 4 row. **Exit gate: Playwright
  proves the shell survives a product being down.**
- Feature floor §3, items covered here:
  - Operator console on its own origin with mandatory MFA.
  - Suspend and reactivate an organization.
  - Agreements, versioned, with an acceptance gate.
  - Organization switcher.

## 1. Requirements (analysis)

### 4a: control-plane and member APIs

| #   | Requirement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Source               |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| C1  | **Agreements (operator):**<br>- `POST /v1/admin/products/{productKey}/agreements` creates a draft: `{agreementKey, title, contentType: text/markdown \| application/pdf, bodyBase64}`, ≤ 640 KiB decoded (see B3).<br>- The bytes go to `IObjectStore` under a content-addressed key `agreements/{productId}/{agreementKey}/{sha256}` (identical bytes share one object), and the server computes SHA-256.<br>- Version `n` = max + 1 per (product, key), allocated under a per-key advisory lock.<br>- Upload happens **before** the DB transaction (the object key is content-addressed, so a failed insert only leaves an orphan the janitor can find; never a DB lock across I/O).<br>- `POST …/agreements/{agreementId}/publish {expectedVersion?}` retires the current published version of the key and publishes this one in one transaction, writes audit, and emits outbox `agreement.published.v1`.<br>- `GET …/agreements` (keyset). | V4 §9, feature floor |
| C2  | **Acceptance gate:**<br>- Each published agreement of a product is required.<br>- An organization whose active owner has not accepted the current version is `agreementPending` for that product.<br>- The entitlement lease gains `agreement_pending: boolean` (additive claim).<br>- The guard allows reads and returns **403 `AGREEMENT_PENDING`** on writes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | V4 §5, §9            |
| C3  | **Owner sign-off (member):**<br>- `GET /v1/me/agreements` lists pending agreements for the current org.<br>- `GET /v1/me/agreements/{agreementId}/content` streams the immutable bytes after re-checking the SHA-256.<br>- `POST /v1/me/agreements/{agreementId}/accept {acceptedSha256}` requires an **owner**, an MFA-verified session and an exact hash match; it inserts an append-only acceptance, audits and emits `agreement.accepted.v1`.<br>- Idempotent on `(organization_id, agreement_id)`.                                                                                                                                                                                                                                                                                                                                                                                                                                         | V4 §5, Q-8           |
| C4  | **Maintenance:**<br>- `PATCH /v1/admin/organizations/{orgId}/subscriptions/{productKey}/maintenance {enabled, expectedVersion, reasonCode}` sets `maintenance_mode` (subscription version + 1, history, audit, outbox `subscription.maintenance_changed.v1`).<br>- Product-wide maintenance already exists (`products.status = maintenance`).<br>- The guard returns 503 `MAINTENANCE_MODE`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | V4 §5                |
| C5  | **Suspend/reactivate an organization:**<br>- `PATCH /v1/admin/organizations/{orgId}/status {status: active \| suspended, expectedVersion, reasonCode}` (new `organizations.version`, migration 0009).<br>- Suspension revokes every customer session of the org (DB `revoked_at` plus `revoked:sid:*` after commit) and emits `organization.status_changed.v1`.<br>- Leases carry `org_active`; the guard denies everything with 403 `ORGANIZATION_SUSPENDED`.<br>- identity-api `switch-org` already refuses non-active orgs.                                                                                                                                                                                                                                                                                                                                                                                                                  | Feature floor        |
| C6  | **Product UI manifests:**<br>- `POST /v1/admin/products/{productKey}/manifests` takes the manifest JSON (strict schema: `schemaVersion 1`, `productKey`, `basePath = /{productKey}/`, `entry` (path under `basePath`, `.js`), `integrity` (`sha384-…`), `navigation[]` (≤ 20 items: `path`, `label`, optional `module`), `minShellVersion`).<br>- The server computes the canonical SHA-256 and stores an append-only `product_manifests` row (uuidv7).<br>- `POST …/manifests/{manifestId}/activate {expectedVersion}` pins it on the product (`products.active_manifest_id`) and emits `product.manifest_activated.v1`.<br>- The shell never fetches a manifest from a product at runtime.                                                                                                                                                                                                                                                    | V4 §4                |
| C7  | **Member guard** (umbrella-api):<br>- `/v1/me/*` accepts gateway assertions carrying `sub`, `sid`, `org_id` and `membership_version`.<br>- The service checks, in one tenant-scoped query (`umbrella_tenant_svc`, RLS by `org_id`), that the membership is active with the same `membership_version`, the session is not revoked and the org is active. Any failure → 401/403.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | V4 §7, §8            |
| C8  | **Workspace:** `GET /v1/me/workspace` returns:<br>- The organization: id, name, status.<br>- The member: owner flag, roles.<br>- For each subscribed **first-party** product (excluding `deactivated` / `archived_deleted`): `productKey`, `displayName`, `state`, `access`, `maintenance` (product or subscription), `agreementPending`, and the pinned manifest (or `null` → "not installed").<br>One query per table, so no N+1.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | V4 §9                |
| C9  | **Gateway:** protected route `/v1/me/` → umbrella-api with token `aud umbrella-shell` and required claims `sid`, `org_id`, `membership_version`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Sprint 2 plan G1     |
| C10 | **MFA evidence in tokens:**<br>- identity-api adds `amr` (RFC 8176: `["pwd"]` or `["pwd","otp"]`) to organization tokens, derived from the parent session's `mfa_verified_at`.<br>- The gateway copies `amr` into the service assertion (additive claim).<br>- umbrella-api requires `otp` in `amr` for owner sign-off (B4).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Q-8, V4 §8           |

### 4b: web apps

| #   | Requirement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U1  | **`packages/ui`:** design tokens (CSS custom properties, light/dark), plus accessible primitives `Button`, `Field`, `Banner`, `Table`, `Dialog` and `EmptyState`, and an `apiClient` (standard error envelope, `Idempotency-Key`, CSRF header, 401 → refresh via `@suntek/auth-client`). No product code.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| U2  | **`apps/umbrella-console-web`** (React 19 + Vite + react-router), served on its own origin:<br>- Operator login → mandatory TOTP (enrolment if missing) → session.<br>- Products: list, create, status (maintenance), plans, manifests (upload, activate).<br>- Organizations: keyset list, 1-form onboarding (owner invite token shown once), detail with subscriptions.<br>- Single toggle with `expectedVersion` and 409 reconciliation, legal hold, maintenance, history.<br>- Organization suspend/reactivate.<br>- Agreements: upload, publish.<br>- Webhooks: register (secret shown once), rotate, deliveries, redeliver.<br>- Audit log.                                                                                            |
| U3  | **`apps/workspace-shell-web`:**<br>- Member login (password, then MFA when enrolled/required) → organization picker (`/v1/identity/me/organizations`) → switch-org → workspace.<br>- Navigation from the pinned manifests. The product UI loads as an ES module from the same-origin `basePath` with **SRI** (`integrity` from the pinned manifest) and mounts via `mount(el, ctx)`.<br>- **Product-unavailable states:** read-only banner, suspended, maintenance (503), agreement pending (owner sign-off screen; other members see "waiting for owner"), not installed, and **load failure / integrity mismatch / product down → isolated error card** while the shell and other products keep working.<br>- Org switch without a reload. |
| U4  | **Edge (`infra/caddy/Caddyfile`):**<br>- One site per app: static bundle plus a same-origin reverse proxy of `/v1/*`, `/oauth2/*` and `/.well-known/*` to the gateway.<br>- Strict CSP: `default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'`.<br>- HSTS, `nosniff`, `Referrer-Policy: no-referrer`.<br>- The shell site proxies `/{productKey}/*` to product UI upstreams (a static stub in E2E).                                                                                                                                                                                                                                                                                             |
| U5  | **Playwright:** console onboarding → toggle → 409 reconciliation; agreement publish → owner sign-off gate → accepted; shell org switch; **stub product served, then stopped / integrity-tampered → error card, shell and the other product keep working (exit gate)**; read-only/suspended banners; operator suspends the org → the shell session is revoked on the next request.                                                                                                                                                                                                                                                                                                                                                            |

## 2. Decisions taken under ambiguity (safest reversible default; logged in PROJECT_CONTEXT §7)

| #   | Ambiguity                                                                                   | Decision                                                                                                                                                                                                                                                                                                                                                                                                        |
| --- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B1  | V4 says "signed `manifest.json` pinned by SHA-256", but not who signs or when it is fetched | **Operator pins:**<br>- The operator uploads the manifest produced by the product's CI; umbrella stores it with its SHA-256 and activates it explicitly. The trust chain is the operator's MFA session plus the append-only, audited record.<br>- No runtime fetch from products, so no SSRF surface and a compromised product server cannot change what the shell loads without a new pin.<br>Recorded as D20. |
| B2  | How the shell loads product UI                                                              | ES module entry with SRI from the pinned manifest, same origin, under CSP `script-src 'self'`. Products ship a single bundled entry (chunks are allowed only if the product adds them to an import map with integrity, Sprint 5).                                                                                                                                                                               |
| B3  | Agreement body upload format                                                                | JSON `bodyBase64` (≤ 640 KiB decoded so the base64 body stays under the gateway's 1 MiB `MAX_BODY_BYTES`; 1 MiB route-specific limit on umbrella-api) so that gateway body hashing and Zod validation stay uniform. Only `text/markdown` and `application/pdf`.                                                                                                                                                 |
| B4  | Who may accept                                                                              | An active **owner** with an MFA-verified session (Q-8). `accepted_as = 'owner'`.                                                                                                                                                                                                                                                                                                                                |
| B5  | Which agreements gate the product                                                           | Every currently published agreement of the product. Publishing a new version re-opens the gate for every org until its owner accepts (V4: "invalidate agreement gates").                                                                                                                                                                                                                                        |
| B6  | Effect of organization suspension                                                           | Everything denied (reads too), sessions revoked, sign-in refused. Reversible by an operator. Distinct from per-product subscription states.                                                                                                                                                                                                                                                                     |
| B7  | Frontend stack                                                                              | React 19, Vite, react-router (library mode), plain CSS with tokens, Vitest + Testing Library (jsdom), no state library. These are boring, well-known tools (ADR 0011).                                                                                                                                                                                                                                          |

## 3. Scalability and performance check

- **Workspace:** at most ~10 products per org. Three indexed queries, all keyed by the org and running
  under RLS: membership+session, subscriptions joined to products and manifests, and pending
  agreements. The shell caches the result in memory and refetches on focus or after a 403/503.
- **Agreements:** a few versions per product. The pending check is a lookup by
  `agreement_acceptances (organization_id, agreement_id)` (unique index).
- **Agreement bytes:** read from the object store on demand (≤ 640 KiB). The SHA-256 is
  re-verified before serving.
- **Manifests:** append-only, a handful per product. The pinned manifest is joined into the workspace
  query.
- **Organization suspension revokes sessions** (revised during implementation):
  - One indexed `UPDATE … RETURNING sid` in the same transaction as the status change (partial index
    on unrevoked sessions per org, migration 0009). Live sessions per org are bounded by members ×
    devices, so one statement stays short; no network I/O inside it.
  - Durable `identity.sessions_revoked.v1` outbox events in chunks of 1000 sids; the outbox relay
    writes `revoked:sid:*` before acknowledging, and umbrella-api also writes them after commit
    (best effort fast path).
- **Maintenance** is not a lifecycle state: it bumps the subscription version and writes audit +
  outbox, but no `subscription_history` row.
- **Static apps:** content-hashed assets with immutable caching; `index.html` is `no-store`.

## 4. Schema (migration 0009, expand-only)

**`umbrella.organizations`:**

- Add `version bigint not null default 1`.
- Add `status_reason_code text`.
- Add `status_changed_at timestamptz`.
- These are metadata-only additions on PG 18 (constant defaults), so there is no table rewrite.

**`umbrella.product_manifests`:**

- Columns:
  - `manifest_id uuid` (uuidv7)
  - `product_id`
  - `manifest jsonb` (object check)
  - `manifest_sha256 bytea(32)`
  - `created_by`, `created_at`
- Unique `(product_id, manifest_sha256)`.
- Append-only trigger.
- RLS: control full, worker none.

**`umbrella.products`:**

- Add a nullable `active_manifest_id`.
- Composite FK `(product_id, active_manifest_id)` → `product_manifests (product_id, manifest_id)`, added `NOT VALID` and then `VALIDATE`.

**Indexes:**

- `identity.sessions (organization_id, sid) where revoked_at is null`.
- `product_agreements (product_id, created_at desc, agreement_id desc)` for the keyset list.

**Grants:**

- Tenant role:
  - Select on `product_agreements` and `product_manifests`.
  - Select + insert on `agreement_acceptances` (RLS by org).
  - Nothing on `identity.sessions`: org-wide session revocation on suspension runs under
    `umbrella_control_svc` with a column-limited `update (revoked_at, revoke_reason)` grant plus
    `select (sid, organization_id, revoked_at)`.

## 5. Test plan

- **Unit:**
  - Manifest schema (path traversal, foreign origin, wrong `basePath`, bad `integrity`).
  - Canonical hash.
  - Agreement content-type and size limits.
  - Guard decisions for `agreement_pending`, `org_active` and maintenance.
  - UI components (Testing Library): toggle dialog 409 flow, product error boundary, SRI loader.
- **Migration/schema:**
  - 0009 runs on 0008 data.
  - `product_manifests` is append-only.
  - FK validated.
  - `organizations.version` is present.
- **RLS:**
  - Tenant A cannot read B's acceptances or workspace.
  - A missing org GUC fails closed.
  - The member guard rejects a stale `membership_version`, a revoked sid and a suspended org.
- **Concurrency:**
  - Parallel publish of two drafts for the same key → one published.
  - Parallel accept → one acceptance row, the other idempotent 200.
  - Parallel org status toggles with the same `expectedVersion` → one 200, rest 409.
- **Failure mode:**
  - Object store down → agreement create 503 and nothing in the DB.
  - Corrupted object (hash mismatch) → content 500 `AGREEMENT_INTEGRITY` and no bytes served.
  - Product UI down → shell error card (E2E).
- **E2E:** U5.

## 6. Rollback

Everything is additive:

- New routes, tables and columns.
- New apps, which are separate static bundles.

Disabling the `/v1/me/` gateway route takes the shell offline without affecting the console or the
products. The migration is expand-only, and the previous API version ignores the new columns.

## 7. Progress log

- 2026-12-03 4a: migration 0009, `amr`/`mfa` claim, operator APIs (maintenance, org suspension,
  manifests, agreements), lease claims `org_active`/`agreement_pending`, member guard and `/v1/me`
  routes, ADR 0011. Found by tests: `FOR UPDATE` after an FK child insert deadlocked parallel
  suspensions (now `FOR NO KEY UPDATE`); SeaweedFS needed volume headroom per bucket. The tenant
  role resolves members through the org-scoped view `umbrella.member_session_context`, not grants
  on the identity schema.
- 2026-12-03 4b-1: `@suntek/ui`, `apps/workspace-shell-web`, `infra/caddy`, `e2e/workspace-shell.spec.ts`
  (owner TOTP enrolment, agreement sign-off, alpha down and alpha tampered → isolated error card
  while beta and the shell keep working, read-only and suspended states, org switch in the same
  document, org suspension → session revoked), ADR 0012. Local E2E needs `pnpm db:migrate` and
  freshly built service images; stale ones gave misleading 404/500 responses.
- 2026-12-03 4b-2: `apps/umbrella-console-web`, console edge site, `e2e/umbrella-console.spec.ts`
  (UI-only: register product + plan + activate, agreement upload/publish/view as text, onboarding
  with the invite shown once, two tabs racing on one subscription → 409 → reconcile → applied,
  history, webhook secret shown once and rotated, audit filtered by org, org suspension, sign-out),
  ADR 0013. The transition table moved to `@suntek/contracts` so the console and the server share it.
  **Sprint 4 (U1–U5) complete.**

## 8. Sprint 4b execution design (analysed 2026-12-03, before coding)

**Split.** 4b ships as two PRs so the exit gate lands first:

- **4b-1:** `packages/ui`, `apps/workspace-shell-web`, `infra/caddy`, and the shell Playwright suite
  with the exit gate (product down / integrity mismatch → isolated error card).
- **4b-2:** `apps/umbrella-console-web` and the console Playwright suite.

No requirement is dropped; U1–U5 are all covered across the two PRs.

**Auth in the browser** (existing identity API, unchanged):

- **Shell sign-in sequence:**
  1. `POST /v1/identity/auth/login` (→ `mfa/verify` or `mfa/enroll[/confirm]` when challenged) returns an identity access token, the organization list, and the `__Host-suntek_id` cookie.
  2. `POST /v1/identity/auth/switch-org` returns an organization token (shell audience) and the `__Host-suntek_org` cookie.
- **Reload:** `POST /v1/identity/auth/refresh` (org cookie), else `/auth/session/refresh` (identity cookie) → the picker, else the login page.
- **Refresh:** goes through `@suntek/auth-client` (`navigator.locks` + `BroadcastChannel`) with an `Idempotency-Key` op id.
- **Token storage:** access tokens are kept in memory only.
- **CSRF:** every unsafe request sends `x-requested-with: suntek-web`.
- **Org switch:** happens without a reload. It unmounts the products, swaps the token and refetches `/v1/me/workspace`.
- **Cookies on plain-HTTP localhost:** `__Host-` cookies need `Secure`, and Chromium accepts `Secure` cookies on `http://localhost`. So E2E runs identity with `COOKIE_SECURE=true` and the apps on `localhost` origins.

**Product module contract (`@suntek/ui`, browser-only types):**

- **Loading:** the entry is loaded with `<script type="module" src="{basePath}{entry}" integrity="{sha384}" crossorigin="anonymous">`.
  - Dynamic `import()` cannot carry SRI.
  - `blob:` URLs would break CSP `script-src 'self'`.
- **Registration:** on evaluation the module calls `globalThis.suntekShell.register(productKey, { mount })`.
- **`mount(el, ctx)`:**
  - Returns `unmount()`.
  - `ctx` is `{ productKey, basePath, organization: {organizationId, displayName}, access, maintenance, navigate(path) }`.
  - Token access for product APIs (`ctx.getAccessToken`) arrives with the first product API in Sprint 5.
- **Failure handling:**
  - Script `error` event (404/502/network, or an integrity mismatch, which the browser reports as an error) → isolated error card.
  - No registration within 10 s → error card.
  - `mount` throwing → error card.
  - A React error boundary sits around each product.
  - Other products and the shell chrome keep working.
- **Access states rendered by the shell before mounting:**
  - `none` with `ORGANIZATION_SUSPENDED` → the whole org is blocked.
  - Agreement pending → owner sign-off screen, or "waiting for an owner" for other members.
  - Maintenance → maintenance card.
  - `read` → read-only banner, and the product is mounted with `access: 'read'`.
  - Not installed (no manifest pinned) → "not available yet".

**Edge (`infra/caddy/Caddyfile`):**

- One site per app; the ports come from environment variables.
- Static `dist` with SPA fallback; `index.html` is `no-store`, `assets/*` are immutable.
- `/v1/*`, `/oauth2/*` and `/.well-known/*` are reverse-proxied to the gateway.
- Security headers: strict CSP, HSTS (deployed TLS only), `nosniff`, `Referrer-Policy: no-referrer`, `frame-ancestors 'none'`.
- Product UI upstreams come from `import /etc/caddy/products/*.caddy`, a per-environment file of `handle /{productKey}/*` blocks. In E2E it points to two Playwright-controlled stub servers.
- Image: `mirror.gcr.io/library/caddy:2.10.2-alpine`; Docker Hub rate-limits CI and the dev box.

**E2E stubs:**

- Products `e2e-alpha` and `e2e-beta` have fixed keys and are created idempotently.
- Each stub server serves `assets/app.js`, which registers and renders a marker.
- The spec stops alpha → the alpha error card appears while beta still mounts and the shell still works.
- A manifest pinned with the wrong `integrity` → integrity error card.

**Frontend tests:** Vitest `jsdom` project for `packages/ui` and the apps. It covers:

- The loader (script error, timeout, registration).
- The access-state gate.
- The error boundary.
- The API client (envelope, CSRF header, 401 → single refresh → retry once).

## 9. Sprint 4b-2 execution design (analysed 2026-12-03, before coding)

**Scope:** `apps/umbrella-console-web` (U2) and the console Playwright suite (U5, console half).
No backend changes are expected. Every screen maps to an existing `/v1/admin/*` route
(`docs/openapi/umbrella-api.json`).

**Operator session:**

- Sign-in is `POST /v1/identity/operator/login` → `/operator/mfa` (TOTP is mandatory).
- Correction to U2: operators are always provisioned with TOTP by `identity-api admin:create`, so
  the console has no enrolment step. An operator without TOTP cannot exist.
- Refresh uses `/operator/refresh` (`__Host-suntek_op` cookie) through `@suntek/auth-client`, with
  lock `suntek:refresh:op` and channel `suntek:auth:op`. Access tokens stay in memory. Logout calls
  `/operator/logout`.
- Roles are enforced by the server only. A 403 shows "Your role cannot do this"; nothing is hidden
  as a security control.

**Screens → routes:**

- **Products:** list (keyset "Load more"), create (first-party requires `manifestUrl`), detail.
  - Status: activate, maintenance or retire, with `expectedVersion`.
  - Plans: list and create. Money is a minor-unit string, never a float.
  - Manifests: upload JSON, validated in the browser with `@suntek/contracts` `productUiManifest`
    before submit; list; activate with the product version.
  - Agreements: upload a `.md`/`.pdf` file (≤ 640 KiB, base64 in the browser), list, view the
    bytes (re-verified by SHA-256), publish.
- **Organizations:** keyset list; 1-form onboarding (customer, legal entity, org, owner email,
  subscriptions); detail.
  - Onboarding shows the owner invite token **once**, in a dialog, never stored. Closing the dialog
    discards it.
  - Detail: status suspend/reactivate (with `expectedVersion` and a reason code), and add a
    subscription.
  - Per subscription: the single toggle (`targetState` restricted to the state machine's allowed
    transitions), legal hold, maintenance, and keyset history.
- **409 reconciliation:** `VERSION_CONFLICT` details carry `currentVersion`/`currentState`. The
  console shows "changed by someone else: now X", refetches the organization, and asks the operator
  to confirm again against the new version. It never auto-retries a state change.
- **Webhooks:** register (the secret is shown once), rotate (shown once), enable/disable,
  deliveries (keyset), redeliver.
- **Audit log:** keyset list, optionally filtered by organization.

**Idempotency:** each form submission draws one `Idempotency-Key`. A retry of the _same_ submission
after a network error reuses it, so a lost response is never applied twice. A new submission draws
a new key.

**Edge:** a second Caddy site, `{$CONSOLE_ADDRESS}`, with the same headers and gateway proxy and no
product routes. E2E serves it on `http://localhost:8081`; identity and the gateway add that origin
to `ALLOWED_ORIGINS`.

**Tests:**

- Unit tests (jsdom): transition options, conflict reconciliation, agreement file encoding and
  limits, manifest validation, one-time secret dialog.
- E2E (`e2e/umbrella-console.spec.ts`):
  1. Operator TOTP sign-in.
  2. Onboarding through the form; the invite token is shown once and is gone after closing.
  3. Suspend a subscription.
  4. A concurrent API change with the same version → the UI shows a 409 → reconcile → the retry
     succeeds.
  5. Agreement upload and publish.
  6. Webhook register with the secret shown once.
  7. Audit log lists the actions.
