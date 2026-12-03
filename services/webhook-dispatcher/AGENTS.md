# services/webhook-dispatcher — signed outbound webhooks

Read `docs/plans/sprint-3-events-entitlements-webhooks.md` (W1–W3) before changing anything here.

- Database: `umbrella_db` as `umbrella_worker_svc` only. Valkey: the `umbrella` ACL user.
- **Fan-out** (`fanout.ts`): consumer group `webhook-fanout` on `stream:umbrella-events`; only
  `WEBHOOK_EVENT_TYPES` (product-scoped, PII-free). One delivery per matching active endpoint,
  deduplicated by `processOnce` and `unique (endpoint_id, event_id)` in one transaction.
  Malformed entries are poison (acknowledged, logged `alert=webhook_poison`).
- **Sender** (`sender.ts`): lease ≤ `SENDER_BATCH_SIZE` due deliveries (≤ `SENDER_PER_ENDPOINT`
  per endpoint per batch) with `SKIP LOCKED` and commit; POST **outside** any transaction; record
  the outcome only while this owner holds the lease. Schedule: immediate → 30 s → 2 m → 10 m →
  1 h → 6 h → 24 h → `dead` (±20 % jitter); operators redeliver dead ones via umbrella-api.
- **Signature**: `X-Suntek-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`,
  one `v1` per valid secret (current, then previous during the 24 h rotation overlap).
- **SSRF** (`transport.ts`): https only; literal IPs and every DNS answer must be public
  (`isPublicAddress`); the socket connects to the vetted address; no redirects; absolute 10 s
  deadline; response read capped at 64 KiB; body capped at 64 KiB. `WEBHOOK_ALLOW_PRIVATE_TARGETS`
  and `WEBHOOK_EXTRA_CA_PEM` exist for local tests only and are refused in deployed environments.
- Health: `GET /health`, `GET /health/ready` on `PORT` 4500.
