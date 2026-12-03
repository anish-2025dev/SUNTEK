# ADR 0001: pnpm TypeScript monorepo, Fastify, Kysely, SQL migrations

- Status: Accepted (2026-12-03)

## Context

V4 §12 prescribes a monorepo (`apps/`, `services/`, `products/`, `packages/`, `infra/`, `docs/`) in
strict TypeScript on Node 22 with Zod at the route boundary, but leaves the HTTP framework, SQL layer
and migration tool open.

## Decision

- pnpm workspaces; TypeScript 6.0 (`strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`).
  TypeScript 7 is not used until `typescript-eslint` supports it.
- Fastify 5 with `fastify-type-provider-zod` and `@fastify/swagger` producing OpenAPI 3.1.
- Kysely for parameterised SQL in repositories.
- Migrations are plain `.sql` files applied by `@suntek/db-migrate`: forward-only, SHA-256 checksums,
  `pg_advisory_lock` against concurrent runners, one transaction per file unless the file starts with
  `-- migrate:no-transaction`.
- Cross-package rules are enforced by dependency-cruiser: no `products/*` → `products/*` imports, no
  `services/*` → `products/*`, packages never import apps/services/products, no cycles.

## Consequences

Schema review happens on SQL that matches V4 §6 line by line. There is no down-migration; rollback is
a new forward migration (expand-and-contract).
