# Engineering standards

## Error envelope

Every HTTP error is `{ "error": { "code", "message", "retryable", "details"?, "productKey"? }, "requestId" }`
(V4 §9). Codes and status mapping live in `packages/contracts/src/errors.ts`; never invent ad-hoc codes.

| Status | Codes                                                                                                                 |
| ------ | --------------------------------------------------------------------------------------------------------------------- |
| 400    | `VALIDATION_ERROR`                                                                                                    |
| 401    | `UNAUTHORIZED`                                                                                                        |
| 403    | `FORBIDDEN`, `PRODUCT_READ_ONLY`, `PRODUCT_SUSPENDED`, `AGREEMENT_PENDING`                                            |
| 404    | `NOT_FOUND`                                                                                                           |
| 409    | `VERSION_CONFLICT`, `INVALID_TRANSITION`, `LEGAL_HOLD_ACTIVE`, `QUOTA_EXCEEDED`, `CONFLICT`, `IDEMPOTENCY_KEY_REUSED` |
| 423    | `ACCOUNT_LOCKED`                                                                                                      |
| 428    | `IDEMPOTENCY_KEY_REQUIRED`                                                                                            |
| 429    | `RATE_LIMITED`                                                                                                        |
| 500    | `INTERNAL`                                                                                                            |
| 503    | `MAINTENANCE_MODE`, `ENTITLEMENT_UNAVAILABLE`, `DEPENDENCY_UNAVAILABLE`                                               |
| 504    | `UPSTREAM_TIMEOUT` (gateway: the upstream did not answer within its timeout)                                          |

## PII and logging

- Logs are structured JSON (pino) with `requestId`/`traceId`. Redaction paths in
  `packages/contracts/src/redaction.ts` cover authorization headers, cookies, passwords, OTPs, tokens,
  secrets, email/phone, PAN/Aadhaar/UAN and bank details. Add new sensitive keys there.
- Never put tokens, invite secrets, OTPs or PII in URLs, query strings, logs or telemetry.

## Database migrations

- Plain SQL in `<service>/migrations/NNNN_name.sql`, forward-only, applied by `@suntek/db-migrate`.
- Expand-and-contract: add nullable → backfill → `NOT VALID` constraint → `VALIDATE CONSTRAINT` →
  switch code → drop old. Use `CREATE INDEX CONCURRENTLY` in a `-- migrate:no-transaction` file on
  large live tables.
- Every tenant-owned table: `organization_id`, ENABLE + FORCE RLS, role-scoped policies, a
  tenant-leading index, and RLS negative tests.
- `uuidv7()` for append/event/session tables; `gen_random_uuid()` for entities. No `pgcrypto`.

## Pagination

Growing lists use keyset pagination over `(created_at, id)` or the `uuidv7` key, with an opaque
base64url cursor and a hard `limit` cap of 100. `OFFSET` is forbidden.

## Transactions

Short transactions only. Never hold a transaction or row lock across network I/O (HTTP, Redis,
Vault/HSM, object storage, SMS/WhatsApp, webhooks). Side effects go through the outbox.
