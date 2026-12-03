# Suntek ecosystem: the ultimate goal and the multi-repository plan

Status: **APPROVED by the owner on 2026-12-03** (answers in §7 and §8). Written 2026-12-03 so that any later session, human or AI, can recover the full
context.

## 1. Sources and precedence

| #   | Source                                                                                                         | Where                                                                                                                                                                                                                                                             | Role                                                                                                                                                                                                                                       |
| --- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| S1  | `SUNTEK_UMBRELLA_MASTER_ARCHITECTURE_V4.pdf`                                                                   | `docs/architecture/` (+ `V4_DIGEST.md`)                                                                                                                                                                                                                           | Architecture of the umbrella, identity, products, isolation, security                                                                                                                                                                      |
| S2  | **Suntek Final Architecture Package** (30 Nov 2026), uploaded by the owner on 2026-12-03 as "my ultimate goal" | Private copy in `anish-2025dev/Health-OPR` at `docs/architecture/final-package/` (branch `claude/elegant-feynman-99xbsu`). It is not copied here because it lists unfixed security defects of a private codebase by file and line, and this repository is public. | Full **feature scope** (everything Health-OPR does today), the risk register, testing layers, product lifecycle, entitlement grace, event semantics, data classes, PITR, MFA                                                               |
| S3  | Owner instructions                                                                                             | This file, §6 and §8                                                                                                                                                                                                                                              | "Each project and the umbrella in different repositories"; "update the ultimate goal but don't compromise with features"; ask before creating repos or sessions; save plans before executing; CLAUDE.md in every new repository and branch |
| S4  | `CLAUDE.md`                                                                                                    | Repository root                                                                                                                                                                                                                                                   | Engineering constitution; applies to every repository                                                                                                                                                                                      |

Precedence: **S3 > S4 > S1 > S2** for structure and engineering rules. **S2 is the floor for features**: every
capability listed in §3 must exist in the final ecosystem, with S2's acceptance criteria or stronger.

## 2. How S2 differs from what we are building, and what wins

S2 recommends evolving the existing Health-OPR repository in place, as a **single-repository modular monolith**
(one database cluster with a schema per context, a PostgreSQL outbox and queue, and products split into separate
processes only when an evidence gate is met). The owner has since asked for **one repository per product plus one
for the umbrella**, and V4 (S1) already mandates separate product databases, runtimes, credentials and Redis
namespaces. The reconciled decision:

| Topic             | S2 (package)                                                                                                                | S1 (V4) + owner                                         | **Reconciled decision**                                                                                                                                                                                                                         |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Repository layout | One monorepo                                                                                                                | Separate repos (owner, 2026-12-03)                      | **Umbrella repo + one repo per product** (§4). Shared code ships as versioned packages.                                                                                                                                                         |
| Data isolation    | Schema per context in one cluster; separate DB only on a gate                                                               | `umbrella_db`, `hrs_db`, `opr_db`, separate credentials | **Separate databases per plane** (V4). One PostgreSQL server per environment can host them all at first, so the cost stays close to S2's.                                                                                                       |
| Event transport   | PostgreSQL outbox + PostgreSQL job queue; no broker yet                                                                     | Outbox → Redis Streams                                  | **Outbox in every plane (both agree).** Inside a plane, jobs run on a PostgreSQL `SKIP LOCKED` queue (S2). Across planes, the relay publishes to Valkey Streams (V4); consumers keep an inbox for dedupe and an `aggregateVersion` check (S2).  |
| Identity          | In-repo module, OIDC-compatible                                                                                             | Identity service, OIDC + PKCE S256, ES256 JWKS          | **V4**: identity runs in the umbrella repo as its own service. S2 additions adopted: memberships across organizations, org switch, employee company-code + OTP sign-in, a separate patient realm owned by HealthOS.                             |
| Entitlements      | Snapshot in token, 24 h grace for low-risk actions, fresh check for high-risk ones                                          | Signed short-lived leases; fail closed on mutations     | **Both:** signed lease or snapshot. Reads and low-risk writes continue inside a risk-classed grace window. High-risk mutations (payroll approval, billing, role changes, purge) fail closed. **The grace policy itself is owner question R-5.** |
| Product lifecycle | trial → active → grace → read_only → cancelled (export window) → decommissioning → archived                                 | 7-state toggle with legal hold                          | **V4 7-state machine plus S2's export window and decommission/archive steps.** Legal hold blocks purge.                                                                                                                                         |
| Process isolation | Same image; per-product processes only on a gate                                                                            | Separate runtimes                                       | **Separate runtimes from day 1** (this follows from the separate repos).                                                                                                                                                                        |
| Kubernetes        | Not yet                                                                                                                     | Docker/OCI                                              | **Not yet** (both agree).                                                                                                                                                                                                                       |
| Testing           | Keeps all existing layers and adds an isolation matrix, payroll golden files, failure injection, k6 load tests, PITR drills | CLAUDE.md §5 (8 layers, 7 CI gates)                     | **Union of both.** Nothing from either list is dropped.                                                                                                                                                                                         |

## 3. Feature floor (nothing below this ships as "done")

**Umbrella (control plane):**

- Organization onboarding (one form, first branch, owner invite to an identity email).
- Suspend and reactivate an organization.
- Product catalog, plans and modules.
- Subscriptions (7-state machine, append-only history).
- Agreements: versioned, with acceptance gate.
- Expiry warnings at 3 days.
- Entitlement leases and snapshots.
- Billing adapter (Razorpay/Stripe; GST scope is owner question Q-5).
- Central audit.
- Telemetry and usage metering.
- Legal hold.
- Lifecycle purge with an export window.
- Operator console on its own origin, with mandatory MFA.

**Identity:**

- One global identity per person, with memberships in many organizations.
- Organization switcher.
- Password (Argon2id) and lockout.
- TOTP MFA with recovery codes, and step-up authentication.
- Employee sign-in with company code + mobile + OTP.
- Sessions per device; "sign out everywhere"; revocation on the next request.
- Refresh rotation with reuse detection and multi-tab safety.
- ES256 JWKS with key rotation and no forced sign-outs.
- Invites sent in the POST body, never in a URL.
- DPDP account lifecycle up to erasure.

**Suntek-HRS** (code `SUNTEK_MGT`):

- Organization structure: departments, designations, shifts, holidays.
- Employees, including bulk import.
- Device registration.
- Geofenced attendance: radius + GPS accuracy + OTP.
- Regularizations.
- Leave: per-type approvers, "ask for information", lock-before-read decisions.
- Payroll engine in BigInt paise:
  - Approved runs are immutable.
  - Org-wide and branch runs never overlap.
  - Branch scoping on runs, items, payslips and exports.
  - Golden-file tests against the payroll adviser's examples.
- Effective-dated statutory rules (EPF, ESI, PT, LWF, gratuity) and a branch-scoped statutory CSV.
- Payslip PDF, ZIP and CSV.
- Loans and salary advances: Finance payout plus payroll deductions.
- Claims with object-storage evidence and retention.
- Tasks with review and reminders; branch-scoped.
- Shift and profile change requests.
- Employee messages: branch-scoped, with read tracking.
- Workforce and owner analytics (HRS data only).

**HealthOS / Suntek-OPR** (code `SUNTEK_OPS`):

- Patients, with contact ↔ patient links. Phone is a contact, never an identity, and patients are never auto-merged.
- Duplicate detection (normalised-name bigram similarity), merge and inactivation.
- Versioned privacy notices and append-only consent.
- DPDP data-principal requests.
- Doctors with weekly sessions and time off. Time off is also fed from HRS leave events.
- Booking with row locks and idempotency keys.
- Walk-ins and tokens.
- Live queue and tracking link (the bundle is patient-safe).
- Patient portal on its own origin: phone OTP, multi-hospital join, its own OIDC client and realm.
- WhatsApp bot with in-chat registration and a raw-body-signed webhook on every path.
- Durable appointment notifications through the outbox.
- Clinic analytics.

**Cross-cutting:**

- Branch-scope and tenant isolation matrix covering every route.
- Fail-closed rate limits and OTP limits, plus an SMS budget.
- Provider calls happen only outside transactions, through workers.
- Data classification:
  - No patient data in HRS analytics.
  - Events carry identifiers only.
  - A redaction list per data class.
- Health reported per product and per dependency.
- Restore reconciliation after a restore.
- PITR: RPO ≤ 5 min, RTO ≤ 4 h, 35 days.
- Build once and deploy by digest (cosign).
- OTel traces, RED metrics and central logs.
- k6 load targets: p95 < 300 ms for reads and < 800 ms for writes, errors < 0.1 %.
- Failure injection.

Every item in S2's risk register (FR-01 to FR-20) must be covered by design and by a regression test in the
repository that owns it.

## 4. Proposed repositories

| Repository                                   | Visibility | Contains                                                                                                                                                                                                                                                                                                     | Database / runtime                                                                    |
| -------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `anish-2025dev/SUNTEK` (exists)              | public     | Umbrella API, identity API, gateway BFF, outbox relay/worker, umbrella-console-web, workspace-shell-web (staff shell), **shared SDK packages** (`contracts`, `tenant-db`, `entitlement-guard`, `service-assertion`, `auth-client`, `http-kit`, `redis-kit`, `crypto-kit`, `telemetry-sdk`, `ui`, `test-kit`) | `umbrella_db` (+ `identity` schema), Valkey `umbrella`/`identity`/`gateway` ACL users |
| `anish-2025dev/suntek-hrs` (new)             | private    | HRS API, HRS worker, `product-hrs-ui` package that the shell loads, HRS migrations and tests                                                                                                                                                                                                                 | `hrs_db`, Valkey `hrs` ACL user, bucket prefix `hrs/`                                 |
| `anish-2025dev/suntek-healthos` (new)        | private    | OPR API, OPR worker (notifications, WhatsApp), `product-opr-ui` package, `patient-portal-web`, OPR migrations and tests                                                                                                                                                                                      | `opr_db`, Valkey `opr` ACL user, bucket prefix `opr/`                                 |
| `anish-2025dev/Health-OPR` (exists, private) | private    | **Legacy reference** and the source of the business rules and tests that get ported. It is not rewritten; see R-3 for whether it still gets Phase 0a fixes.                                                                                                                                                  | as today                                                                              |

**Sharing code across repositories:**

- The SDK packages are published from `SUNTEK` to **GitHub Packages** (npm, scope `@suntek`) with semver and changesets.
- Product repositories pin exact versions, and Renovate opens the upgrade PRs.
- Event and OpenAPI contracts are versioned the same way. Each product's CI runs consumer contract tests against the published `@suntek/contracts`.
- Products never import each other (V4 rule). They talk only through umbrella contracts, HTTP with mTLS + signed assertions, or events.

**Local and E2E stack:**

- Each product repository has its own `compose.dev.yml`.
- `SUNTEK` gets an `ecosystem` compose file that pulls product images by digest, for the cross-repo Playwright suite: onboarding → subscribe HRS/OPR → shell loads only the entitled product.

## 5. Phased roadmap (each phase starts with an analysis and context update)

| Stage               | Repository      | Content                                                                                                                                                                                                                                                     | Exit gate                                                                                                |
| ------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Sprint 0 ✅         | SUNTEK          | Monorepo, CI with 7 gates, dev stack                                                                                                                                                                                                                        | CI green                                                                                                 |
| Sprint 1 ✅ (PR #2) | SUNTEK          | Umbrella data plane, operator API, toggle, quotas, audit, outbox write                                                                                                                                                                                      | 189 tests green                                                                                          |
| Sprint 2 (PR #3)    | SUNTEK          | Identity API: global identity, memberships, MFA, sessions, refresh, JWKS. Gateway BFF. `redis-kit`, `service-assertion`, `auth-client`, TOTP                                                                                                                | Revoked sid fails on next request; parallel refresh safe; MFA bypass negatives                           |
| Sprint 3 (planned)  | SUNTEK          | Outbox relay → Streams, entitlement leases + 24 h risk-classed grace (R-5), HMAC webhooks to external apps, **publishing the SDK to GitHub Packages**                                                                                                       | Duplicate ×5 → 1 effect; Valkey down → high-risk mutations fail closed                                   |
| Sprint 4            | SUNTEK          | Operator console + staff shell (organization switch, product-unavailable states)                                                                                                                                                                            | Playwright: shell survives product down                                                                  |
| Sprint 5.0          | SUNTEK          | Product enablement: access catalogs, access-context resolve + `@suntek/access-context`, tenant member/branch admin (phone invites), branch events, gateway product routes, product template, SDK vendoring (`plans/sprint-5-product-enablement-and-hrs.md`) | A product request flows gateway → product with resolved permissions; role change visible on next request |
| Sprint 5a           | suntek-hrs      | Bootstrap the repo from the template (CLAUDE.md, CI gates, SDK). Port HRS modules one at a time, porting each one's tests and adding the S2 fixes as regression tests first                                                                                 | Payroll golden files exact; isolation matrix 0 leaks                                                     |
| Sprint 5b           | suntek-healthos | OPR parity + patient portal + WhatsApp, then IPD, lab, pharmacy and patient billing records (all in the first HealthOS build)                                                                                                                               | Booking concurrency; portal bundle isolation; consent append-only; bed allocation race                   |
| Sprint 6            | all             | Record-keeping billing (no payment processing, Q-5), break-glass support, lifecycle purge + export window                                                                                                                                                   | Overdue → grace → read_only matrix green; legal hold blocks purge                                        |
| Sprint 7            | all             | OCI deployment, PITR, digests, observability, k6, failure injection, DR                                                                                                                                                                                     | RPO/RTO drills; k6 targets                                                                               |

## 6. Working agreement for multi-repo work

1. **Before creating any repository, session or scheduled task, ask the owner** (owner instruction, 2026-12-03).
2. Every new repository and every long-lived branch carries a `CLAUDE.md`:
   - the ecosystem constitution, plus product-specific rules;
   - a `docs/PROJECT_CONTEXT.md` that links back here;
   - an `AGENTS.md` for the product.
3. Before each phase: re-read the sources, write an analysis and plan in `docs/plans/<phase>.md`, update
   `PROJECT_CONTEXT.md` and the stage table in §5, and only then write code.
4. Workflow per repository: `feature/*` → `dev` → `main` by PR. CLAUDE.md gates apply unchanged.

## 7. Owner questions (blocking repository creation)

| #   | Question                                                                                                                                                                                                                                             | Proposed default                                                                             |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| R-1 | Approve the repository split in §4 (names, visibility, umbrella hosts identity + shell + SDK)?                                                                                                                                                       | As in §4                                                                                     |
| R-2 | How to build the product repositories: (a) a fresh TypeScript implementation on the SUNTEK stack, porting every Health-OPR business rule and test as the acceptance spec, or (b) seed them from Health-OPR's code and history and refactor in place? | (a): keeps one stack and the CLAUDE.md rules; Health-OPR's tests become the parity checklist |
| R-3 | Does Health-OPR still get the S2 Phase 0a/0b defect fixes, because it goes live before the new repos are ready?                                                                                                                                      | Only if it will hold real data before Sprint 6                                               |
| R-4 | Will existing Health-OPR data be migrated into the new repositories, or is everything still synthetic?                                                                                                                                               | Synthetic only, so no migration                                                              |
| R-5 | Entitlement grace when the umbrella is unreachable: reads and low-risk writes continue for 24 h?                                                                                                                                                     | 24 h for reads and low-risk writes, fail closed for high-risk ones                           |
| R-6 | Permission to spawn parallel sessions (one per repository) or keep everything in this session                                                                                                                                                        | Single session, sequential                                                                   |

## 8. Decision log

| Date       | Decision                                                                           | By                                                                            |
| ---------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| 2026-12-03 | Package S2 adopted as the feature floor; structure follows owner + V4 (multi-repo) | Owner instruction ("update ultimate goal but don't compromise with features") |

## 9. Owner answers (2026-12-03, recorded verbatim in substance)

| #              | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R-1            | **Approved:** create private `anish-2025dev/suntek-hrs` and `anish-2025dev/suntek-healthos` **when their sprint starts** (after Sprint 3), each with `main`/`dev`, `CLAUDE.md`, `AGENTS.md`, `docs/PROJECT_CONTEXT.md` and the 7 CI gates                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| R-2            | **Fresh TypeScript**: port every Health-OPR rule; Health-OPR's tests are the parity checklist                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| R-3/R-4        | **Synthetic data only**: Health-OPR stays a reference, gets no fixes and needs no data migration                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| R-5            | **24 h grace** on the last signed lease for reads and low-risk writes; high-risk mutations (payroll approval, role changes, billing changes, purge) fail closed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| R-6            | **Single session, sequential** (no parallel sessions)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Merge          | **May squash-merge own PRs into `dev`** once every CI gate is green on GitHub. Never touch `main` or `demo2`; the owner promotes `dev` → `main`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| SDK            | **Publish `@suntek/*` to GitHub Packages**; product repos pin exact versions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Q-1            | `demo2` and the Render/Neon demo stay **untouched forever**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Q-2            | Scale target: **50 hospitals × 300 staff × 200 OPD visits/day**; k6 p95 < 300 ms reads / < 800 ms writes, errors < 0.1 %                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Q-3            | Branch-scoped payroll users **never** see org-wide runs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Q-5            | **No payment processing anywhere.** (a) The umbrella keeps **record-keeping-only billing** of Suntek → organizations: plans, invoices, due dates, reminders, and payments recorded manually by an operator (UPI/bank reference). Overdue amounts drive the grace/read-only toggle. (b) HealthOS keeps **patient billing records** (OPD/IPD charges, bills, receipts, dues; staff mark cash/UPI/card as paid), and those records follow the patient-privacy rules (data class patient-administrative, RLS, consent, redaction, no export to other products). No Razorpay/Stripe integration; V4's payment-gateway webhooks are replaced by manual payment entries plus audit. |
| Q-6            | OPR owns clinical departments (no HRS FK)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Q-7            | Patients are organization-wide                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Q-8            | TOTP MFA mandatory for platform operators, organization owners and admins, with step-up for high-risk actions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Q-9/Q-10       | Keep everything; purge only after cancellation + export window + no legal hold. PITR 35 days + 12 monthly encrypted dumps                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Q-11           | Free tiers only (OCI Always Free, GitHub free, self-hosted observability); paid options are documented, not used                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Q-12           | Port Health-OPR payroll/statutory tests as golden files, add hand-computed edge cases. Payroll is flagged **"not certified for go-live"** until the payroll adviser signs off                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| HealthOS scope | **OPD + IPD (admissions, beds, transfers, discharge) + lab + pharmacy, all in the first HealthOS build**, alongside full Health-OPR OPD parity                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Deploy         | **CI-only.** Build images and the deploy kits (compose/Caddy/PITR/DR scripts), tested in containers. The owner provisions OCI later, following a runbook                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Providers      | MSG91 (SMS) and Meta WhatsApp Cloud API adapters with contract-tested fakes; the owner adds keys at deploy time                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Ambiguity      | Pick the safest reversible default, log it in `PROJECT_CONTEXT.md` §7 "Decisions pending owner review", and continue. Payroll, privacy and legal items are flagged "not certified"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Autonomy       | After this Q&A the owner is unavailable: continue sprint after sprint without input, never compromising on features, testing or scalability                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
