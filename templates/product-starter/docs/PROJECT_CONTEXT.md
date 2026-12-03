# __PRODUCT_NAME__ — Project Context (living record)

> Read this first after [`CLAUDE.md`](../CLAUDE.md). It records what is built, every decision and its
> reason, and what comes next. Update it in the same pull request whenever a feature, decision or
> deployment fact changes. Ecosystem-wide context lives in `anish-2025dev/SUNTEK`
> (`docs/PROJECT_CONTEXT.md`, `docs/architecture/V4_DIGEST.md`, ADR 0014 and
> the product plan under `docs/plans/`).

## 1. Goal

__PRODUCT_NAME__ is a product plane of the Suntek ecosystem. TODO(owner): describe its scope in one paragraph.
Customers reach it through the Suntek workspace shell; Umbrella decides which organizations may use it
(entitlements) and what each member may do (product access catalog, ADR 0014). __SHORT__ owns its data in its own
database and never shares tables, credentials or runtimes with another plane.

## 2. Repository facts

- Private repository `anish-2025dev/__PRODUCT_KEY__` . Branches: `main` (releases only),
  `dev` (integration); work on `feature/*` / `fix/*`, every PR targets `dev`. Conventional commits.
- pnpm workspace: `apps/__short__-api`, `apps/__short__-worker`, `packages/__short__-db`, `packages/product-__short__-ui`.
- The Suntek SDK (`@suntek/*`) is vendored from a pinned SUNTEK commit (`vendor/suntek-sdk/SOURCE`) until the
  owner publishes it to GitHub Packages; CI verifies checksums before every install.
- Scaffolded from SUNTEK `templates/product-starter` (`node scripts/product/scaffold.mjs`); the SUNTEK
  commit is recorded in `vendor/suntek-sdk/SOURCE`.

## 3. Architecture (as built)

| Piece          | What it does                                                                                                                                    |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `__short__-api`      | Fastify API behind the gateway route `/v1/p/__PRODUCT_KEY__/*`: assertion → entitlement guard → access context → `withTenant`; `/_umbrella/health`.  |
| `__short__-worker`   | Consumer group `__PRODUCT_KEY__` on `stream:umbrella-events`: branch projection, inbox pruning.                                                      |
| `__short___db`       | Schema `__short__`; roles `__short___owner` / `__short___app` / `__short___worker`; FORCE RLS on every tenant table; `branch_refs`, `processed_events`, `audit_events`. |
| Valkey (`__short__`) | Assertion replay guard, entitlement and access L2 caches; read/consume-only on the Umbrella stream (ACL selector).                              |
| UI module      | `product-__short__-ui`: shell mount module and the __SHORT__ access catalog.                                                                                |

## 4. Status

| Stage     | Scope                                                                                                          | State   |
| --------- | -------------------------------------------------------------------------------------------------------------- | ------- |
| bootstrap | Workspace, CI (7 gates), request pipeline, `/_umbrella/health`, branch projection, isolation matrix            | built   |
| next      | TODO(owner): first domain module                                                                               | planned |

## 5. Decisions (safest reversible defaults)

| Date       | Decision                                                                                                                            | Reason                                                                                                     |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| __DATE__ | Database roles are `__short___owner`, `__short___app`, `__short___worker` instead of a shared `suntek_app`.                                           | Roles are cluster-global; product-prefixed roles keep credentials separate per plane (CLAUDE.md §4).       |
| __DATE__ | Umbrella's internal API is a contract stub in integration and E2E tests; the stub verifies real ES256 peer assertions.   | The boundary itself is never mocked; the ecosystem E2E runs the real Umbrella.                                |
| __DATE__ | The `__short__` Valkey user may only read and consume `stream:umbrella-events` (ACL selector without XADD/XDEL/XTRIM/DEL).                | A product must never be able to forge or destroy Umbrella events.                                          |
| __DATE__ | `GET /v1/branches` is readable by every member of the organization (identifiers and status only).                                   | Branch names are not sensitive; records under them are permission- and scope-checked.                      |

## 6. How to resume

1. Read `CLAUDE.md`, this file and the product plan.
2. Run the local commands in [`AGENTS.md`](../AGENTS.md); everything must pass before you change code.
3. Port legacy behaviour as failing regression tests first (CLAUDE.md §9).
