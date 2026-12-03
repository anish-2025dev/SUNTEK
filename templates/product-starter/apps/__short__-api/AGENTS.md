# __short__-api

Fastify service built with `@suntek/http-kit` (`createServiceApp`): redacted logs, request ids, Zod
validation, the standard error envelope, `X-Auth-*` stripping and OpenAPI 3.1 (`pnpm openapi` writes
`docs/openapi/__short__-api.json`; CI fails when it is stale).

## Request pipeline (`src/http/pipeline.ts`)

1. `preValidation`: verify the assertion (ES256, ≤ 30 s, audience `__PRODUCT_KEY__-api`, method + path + exact
   body hash, single-use `jti` in Valkey). Route `config.caller` decides who may call: `gateway` (default,
   members), `umbrella` (`/_umbrella/*`), `none` (health only). A replay-store outage is 503, never a pass.
2. `preHandler`: `EntitlementGuard.enforce(org, risk)` (risk from the method; declare `config.risk: 'low'`
   only for genuinely low-risk writes). Stale or unreachable entitlements fail closed for mutations.
3. `preHandler`: `AccessResolver.resolve(member, risk)` sets `req.access` (cached per `membership_version`,
   superseded by `organization.member_changed.v1`).
4. Handlers call `memberOf(req)`, check permissions in the service with `requirePermission`, and run SQL
   inside `withTenant(db, organizationId, …)`.

Modules follow `routes (Zod) → service (rules, transactions) → repository (parameterised SQL)`. Lists use
keyset pagination; never `OFFSET`.

## Runtime (`src/runtime.ts`)

Bounded `__short___app` pool, fail-fast Valkey clients (a dedicated one for the blocking event read), peer key for
Umbrella calls, and a broadcast `StreamTail` that invalidates entitlement and access caches.

## Tests

- `tests/unit`: configuration and health rules.
- `tests/integration`: real PostgreSQL, Valkey and ES256; Umbrella's internal API is `tests/support/umbrella-stub.ts`,
  which verifies peer assertions exactly like umbrella-api (never a mocked boundary).
