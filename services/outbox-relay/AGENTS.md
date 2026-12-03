# services/outbox-relay — Transactional outbox relay and janitor

Read `docs/plans/sprint-3-events-entitlements-webhooks.md` (E1, E2) before changing anything here.

- Database: `umbrella_db` as `umbrella_worker_svc` only (`WORKER_DB_URL`). Valkey: the `umbrella`
  ACL user (`stream:umbrella-*`).
- Relay tick: lease ≤ `RELAY_BATCH_SIZE` rows with `FOR UPDATE SKIP LOCKED` (setting
  `available_at = lease_until`, so expired leases become due again) and **commit**; then
  `XADD stream:umbrella-events MAXLEN ~ N *` outside any transaction; then ack only rows still
  `leased` by this owner. Failures go back to `pending` with exponential backoff + jitter; after
  `RELAY_MAX_ATTEMPTS` leases a row becomes `dead` and is logged with `alert=outbox_dead`.
- Never pass the event id as the stream entry id (`*` only). Consumers deduplicate with
  `processOnce` (`@suntek/umbrella-db`) or their own plane's `processed_events`.
- Janitor: published rows older than `OUTBOX_RETENTION_DAYS` (uuidv7 key range) and dedupe rows
  older than `PROCESSED_RETENTION_DAYS`, in bounded batches; pending/dead rows are never pruned.
- Health: `GET /health` (loop progressing), `GET /health/ready` (PostgreSQL + Valkey) on `PORT` 4400.
- Shutdown waits for the current tick; a lease interrupted by a crash simply expires and is retried.
