# services/umbrella-api — Umbrella control plane

- Layering: `routes` (Zod schemas, auth hooks) → `service` (domain rules, transactions) →
  `repository` (Kysely, parameterised SQL). No SQL in routes or services.
- Database roles: operator routes use `umbrella_control_svc`; tenant self-service (`/v1/me/*`,
  `/v1/customer/*`) uses `umbrella_tenant_svc` inside `withTenant`; workers use `umbrella_worker_svc`.
- Subscription state changes go only through the single-toggle service: `SELECT … FOR UPDATE`,
  `expectedVersion` check, transition matrix, history + audit + outbox in one transaction, idempotency key.
- Never call Redis, HTTP or object storage inside a database transaction.
- Migrations live in `migrations/`; every new tenant table needs RLS and a cross-tenant test.
