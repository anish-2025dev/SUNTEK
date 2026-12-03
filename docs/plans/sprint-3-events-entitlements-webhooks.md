# Sprint 3: outbox relay, entitlement leases, webhooks, SDK publishing (analysis and plan)

Status: implemented on `feature/sprint-3-events-entitlements` (PR into `dev`); decisions in ADR 0010.

Sources:

- V4 §1 #6 (zero-stale-write entitlements), §10 (Redis keys, relay loop, webhooks, leases) and gate 4.
- Stage table `architecture/ECOSYSTEM_MULTI_REPO_PLAN.md` §5, Sprint 3 row. Exit gate: a duplicate
  delivered ×5 has one effect, and high-risk mutations fail closed while Valkey is down.
- Owner answers:
  - R-5: 24 h grace for reads and low-risk writes; high-risk actions fail closed.
  - SDK: publish `@suntek/*` to GitHub Packages.
  - Q-5: no payment processing, so no Razorpay/Stripe inbound webhooks.
  - Q-11: free tiers only.

## 1. Requirements (analysis)

| #   | Requirement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Source             |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------ |
| E1  | **Outbox relay worker** (`services/outbox-relay`, role `umbrella_worker_svc`). Loop:<br>1. Lease up to 100 due rows with `FOR UPDATE SKIP LOCKED`.<br>2. `attempts >= 10` → `dead` and alert; otherwise lease (`lease_owner`, `lease_until = now() + 30 s`, `attempts + 1`) and **commit**.<br>3. `XADD stream:umbrella-events * event_id … type … payload …` **outside** the transaction.<br>4. Ack `published` only where `status = 'leased' AND lease_owner = me`.<br>5. On failure: back to `pending` with exponential backoff + jitter in `available_at`.                                                                                                           | V4 §10             |
| E2  | Consumers dedupe with `processed_events (consumer_name, event_id)`, `ON CONFLICT DO NOTHING` in the **same transaction** as the effect. Redis consumer groups (`XREADGROUP`, `XACK`, `XAUTOCLAIM` for stuck entries).                                                                                                                                                                                                                                                                                                                                                                                                                                                    | V4 §10             |
| E3  | **Entitlement snapshot** per (organization, product):<br>- Fields: `state`, plan, quota limits, `subscription.version`, `legal_hold`.<br>- Served by umbrella-api `POST /_internal/v1/entitlements/resolve`: callers must present a service assertion; the response is a **signed lease** (ES256 umbrella key, `typ suntek-lease+jwt`).<br>- Cached as L1 (in-process, 15 s) and L2 (Valkey `ent:{orgId}:{productKey}`, 30 s).<br>- Invalidated by the `subscription.*` stream events. Pub/Sub `ent:invalidate` is only a hint.                                                                                                                                          | V4 §1 #6, §10      |
| E4  | **`@suntek/entitlement-guard`** (SDK): `guard.check({ organizationId, productKey, risk })`, where `risk` is `read`, `low` or `high`.<br>1. Fresh snapshot (≤ 30 s): decided by state (`active`/`trial` full; `read_only` reads only; `suspended`/`cancelled`/`archived_deleted` nothing).<br>2. Umbrella unreachable but the last verified lease is < 24 h old: `read` and `low` follow the last state; **`high` → 503 `ENTITLEMENT_UNAVAILABLE`**.<br>3. Lease older than 24 h, or none: `read` is allowed only if the last state allowed reads (read-only lock, logged); every write → 503.<br>4. Legal hold unknown → purge refused.<br>Worker commits use `high`.    | R-5, V4 gate 4     |
| E5  | Risk classes are **declared per route** in product code (`config: { risk: 'high' }`). Defaults: GET = `read`, any other method = `high` unless explicitly downgraded to `low`. Low-risk is an allow-list (e.g. OPD queue updates, attendance punches). High-risk: money, payroll, deletes, exports, role/permission or member changes, anything destructive.                                                                                                                                                                                                                                                                                                             | R-5 (safe default) |
| W1  | **Webhook endpoints** (migration 0008, expand-only):<br>- `webhook_endpoints`: product-scoped and optionally organization-scoped; `url` (https only); event-type allow-list; secret encrypted with `crypto-kit` (shown once, rotation keeps the previous secret 24 h); status.<br>- `webhook_deliveries`: uuidv7, one per (endpoint, event); unique `(endpoint_id, event_id)`.                                                                                                                                                                                                                                                                                           | V4 §10, D16        |
| W2  | **Webhook delivery worker**:<br>1. Consumes the stream (consumer group `webhook-fanout`) and creates deliveries with dedupe.<br>2. Sender: leases due deliveries with `SKIP LOCKED`, commits, POSTs outside the transaction.<br>3. Signature `X-Suntek-Signature: t=<ts>,v1=<hex hmac-sha256(secret, ts + "." + raw body)>`, plus `X-Suntek-Event-Id`.<br>4. 10 s timeout, no redirects; SSRF guard: resolve DNS, reject private/loopback/link-local/metadata IPs, pin the resolved IP.<br>5. Backoff: immediate → 30 s → 2 m → 10 m → 1 h → 6 h → 24 h → `dead` (jitter ±20 %).<br>6. Operator APIs: register, rotate secret, list deliveries (keyset), redeliver dead. | V4 §10             |
| W3  | Receiver helper in the SDK: `verifyWebhook(rawBody, header, secrets[], now)`. Constant-time compare **before** JSON parse; ±300 s window; accepts the current or the previous secret.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | V4 §10             |
| S1  | **SDK publishing:** publish `contracts`, `key-signer`, `service-assertion`, `auth-client`, `entitlement-guard`, `http-kit`, `redis-kit`, `crypto-kit` and `tenant-db` to GitHub Packages from `main` only (release promotion by the owner), with provenance. PRs run a dry-run pack and an API check.                                                                                                                                                                                                                                                                                                                                                                    | Owner answer       |

## 2. Decisions taken under ambiguity (safest reversible default; logged in PROJECT_CONTEXT §7)

| #   | Ambiguity                                                                                                         | Decision                                                                                                                                                                                                                                                                                           |
| --- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | V4 gate 4 says **all** mutations fail closed on stale entitlements; R-5 grants 24 h for reads and low-risk writes | R-5 wins for umbrella **unreachability** only. A fresh snapshot saying `suspended`/`read_only` is always enforced immediately. Recorded as deviation D19.                                                                                                                                          |
| A2  | What happens after the 24 h grace?                                                                                | Read-only lock: reads continue if the last verified state allowed them, all writes → 503. In clinical settings losing read access is itself a safety risk, and V4 already locks standalone apps to read-only on lease expiry.                                                                      |
| A3  | GitHub Packages requires the npm scope to equal the repository owner (`@anish-2025dev`), not `@suntek`            | Publish as `@anish-2025dev/suntek-<name>`. Product repositories depend through npm aliases (`"@suntek/contracts": "npm:@anish-2025dev/suntek-contracts@^0.x"`), so import paths stay `@suntek/*`. This is reversible: if an organization named `suntek` is created later, only the aliases change. |
| A4  | Who registers webhook endpoints?                                                                                  | Operators (`super_admin`) per product, optionally per organization. Tenant self-service comes with the Sprint 4 shell.                                                                                                                                                                             |
| A5  | Inbound payment webhooks (Razorpay/Stripe) in V4 §9                                                               | Out of scope (Q-5: no payment processing).                                                                                                                                                                                                                                                         |

## 3. Scalability and performance check

- **Outbox volume:** about 50 orgs × a handful of toggles/day plus revocations; peak maybe 50 events/s
  (logout storms).
- **Relay query:** when leasing, `available_at` is set to `lease_until`, so a single predicate
  `status IN ('pending','leased') AND available_at <= now()` covers expired leases too. It uses the
  existing partial `outbox_due_idx (available_at, created_at)`; batch 100; poll 250 ms when busy and
  2 s when idle, with jitter.
- **Lock duration:** the lease transaction only updates rows; XADD happens after commit.
- **Stream retention:** `XADD … MAXLEN ~ 1000000`, about 7 days at peak. Consumers that fall behind
  recover from PostgreSQL by re-publishing.
- **Webhook deliveries:**
  - Partial index `(next_attempt_at) WHERE status IN ('pending','leased')`.
  - Per-endpoint concurrency cap of 4.
  - Per-endpoint circuit breaker: 5 consecutive failures → back off to the schedule.
  - Bounded body of 64 KiB.
- **Entitlement reads:**
  - L1 hit rate is about 99 % (15 s TTL); L2 Valkey `GET` on a miss.
  - Umbrella resolve is a single indexed lookup on `subscriptions (organization_id, product_id)`.
- **Cleanup:** published outbox rows older than 7 days and `processed_events` older than 30 days are
  deleted in bounded batches (1000 per transaction) by the relay's janitor. No `OFFSET` scans.

## 4. Schema (migration 0008, expand-only)

- `umbrella.webhook_endpoints`:
  - Columns: uuid pk, `product_id`, nullable `organization_id`, `url`, `event_types text[]`, `secret_ciphertext`, `previous_secret_ciphertext` + `previous_secret_expires_at`, `status`, `version`, timestamps.
  - Check `url ~ '^https://'`.
  - Index `(product_id, organization_id)`.
- `umbrella.webhook_deliveries`:
  - Columns: uuidv7 pk, `endpoint_id`, `event_id`, `status` (`pending|leased|delivered|dead`), `attempts`, `next_attempt_at`, `lease_owner`, `lease_until`, `last_status_code`, `last_error_code`, `delivered_at`, `created_at`.
  - Unique `(endpoint_id, event_id)`.
  - Partial due index.
- Grants:
  - `umbrella_worker_svc`: select/update on outbox and deliveries, insert on deliveries and processed_events, select on endpoints.
  - `umbrella_control_svc`: CRUD on endpoints, select on deliveries.
- `processed_events` pruning grant (delete) for the worker role.

## 5. Test plan

- **Unit:**
  - Backoff schedule and jitter bounds; webhook signature create/verify (tampered body, wrong secret, old timestamp, previous secret).
  - SSRF classifier (IPv4/IPv6 private, mapped, link-local, metadata 169.254.169.254, `localhost`).
  - Lease JWT verify; risk policy matrix (state × freshness × risk).
- **Integration (PostgreSQL 18 + Valkey):**
  - Relay publishes once; 3 relays in parallel never double-publish a row (`SKIP LOCKED`).
  - A relay crash after XADD but before ack → republish → consumers dedupe.
  - Poison event → `dead` after 10 attempts.
  - Consumer receiving a duplicate ×5 → one effect (**exit gate**).
  - Entitlement resolve needs an assertion; invalidation on toggle reaches L2 within one stream read.
- **Failure mode:**
  - Valkey down → guard: high → 503, low/read → allowed within grace (**exit gate**).
  - Umbrella down for > 24 h (fake clock) → read-only lock.
  - Webhook receiver down → schedule → dead → operator redelivery.
- **Concurrency:** parallel redeliver requests produce one delivery; parallel secret rotations with `expectedVersion` → one 200 and the rest 409.
- **E2E:** toggling a subscription to `suspended` through the gateway → a stub product using `entitlement-guard` refuses mutations within one stream read; the webhook receiver stub gets a signed event.

## 6. Rollback

Additive: new workers, new tables and new internal endpoints. Disable the workers to stop
publishing; outbox rows simply accumulate (bounded by volume) and resume when re-enabled.

## 7. Progress log

- **Migration 0008** (webhook tables, RLS, janitor grants): done. URL regex regression: fragments rejected.
- **`services/outbox-relay`** (lease, XADD, ack, janitor) and **`packages/worker-kit`**: done. Exit
  gate: a duplicate delivered ×5 has one effect.
- **Internal entitlement resolve, lease signing, peer trust** (umbrella-api): done.
- **`@suntek/entitlement-guard`**: done. Exit gate: Valkey down → `high` gets 503 and `read`/`low`
  stay within grace.
- **Webhook operator APIs, `services/webhook-dispatcher`, `verifyWebhook`**: done.
- **SDK dry-run pack (every PR) and main-only publish workflow**: done. GitHub Packages has no npm
  provenance, so traceability comes from SHA-256 checksums and the main-only workflow.
- **E2E:** a suspension reaches a product guard within one stream read, and a signed webhook is
  delivered to an HTTPS receiver (6/6 specs pass locally).
- **Deferred to Sprint 4:**
  - Per-endpoint circuit breaker beyond the retry schedule. The schedule plus the 4-per-endpoint
    batch cap bound the load for now.
  - Tenant self-service webhook registration (A4).
