# services/umbrella-api — Umbrella control plane

- Layering: `routes` (Zod schemas, auth hooks) → `service` (domain rules, transactions) →
  `repository` (Kysely, parameterised SQL). No SQL in routes or services.
- Database roles: operator routes use `umbrella_control_svc`; tenant self-service (`/v1/me/*`,
  `/v1/customer/*`) uses `umbrella_tenant_svc` inside `withTenant`; workers use `umbrella_worker_svc`.
- Subscription state changes go only through the single-toggle service: `SELECT … FOR UPDATE`,
  `expectedVersion` check, transition matrix, history + audit + outbox in one transaction, idempotency key.
- Never call Redis, HTTP or object storage inside a database transaction.
- Migrations live in `migrations/`; every new tenant table needs RLS and a cross-tenant test.
- Mutations: read `Idempotency-Key` with `idempotencyKeyFrom`, run the whole command inside
  `runIdempotent` (record + writes + `appendAudit` + `appendOutbox` in one transaction). Never return
  a secret from a stored replay body.
- Encryption/hashing via `ISecretProvider` happens before the transaction opens.
- Lists use keyset cursors (`cursorTimestamp` + `afterCursor` + `toPage`); never OFFSET.
- Operator routes: `onRequest: guard([...roles])`, `security: ADMIN_SECURITY`, an `operationId` and a
  `summary`; regenerate `docs/openapi/umbrella-api.json` with `pnpm --filter @suntek/umbrella-api openapi`.

## Operator API (Sprint 1)

| Method | Path                                                                  | Roles                                            |
| ------ | --------------------------------------------------------------------- | ------------------------------------------------ |
| POST   | `/v1/admin/products`                                                  | super_admin                                      |
| GET    | `/v1/admin/products`, `/v1/admin/products/:productKey`                | all operator roles                               |
| PATCH  | `/v1/admin/products/:productKey/status`                               | super_admin                                      |
| POST   | `/v1/admin/products/:productKey/plans`                                | super_admin, billing_ops                         |
| GET    | `/v1/admin/products/:productKey/plans`                                | all operator roles                               |
| POST   | `/v1/admin/products/:productKey/telemetry-metrics`                    | super_admin                                      |
| POST   | `/v1/admin/organizations` (1-form onboarding)                         | super_admin, billing_ops                         |
| GET    | `/v1/admin/organizations`, `/v1/admin/organizations/:orgId`           | all operator roles                               |
| POST   | `/v1/admin/organizations/:orgId/subscriptions`                        | super_admin, billing_ops                         |
| PATCH  | `/v1/admin/organizations/:orgId/subscriptions/:productKey/state`      | super_admin, billing_ops (state machine narrows) |
| PATCH  | `/v1/admin/organizations/:orgId/subscriptions/:productKey/legal-hold` | super_admin                                      |
| GET    | `/v1/admin/organizations/:orgId/subscriptions/:productKey/history`    | all operator roles                               |
| GET    | `/v1/admin/audit-events`                                              | super_admin, auditor                             |
