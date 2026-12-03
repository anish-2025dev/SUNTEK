# __short__-worker

Background runtime of the __SHORT__ plane. Consumers read `stream:umbrella-events` with a consumer group
(`StreamConsumer`, at-least-once) and apply each event at most once through the inbox
(`processOnce(db, consumer, eventId, organizationId, effect)`: dedupe row and effect commit together, in the
event's tenant context).

- `branch-sync`: `organization.branch_changed.v1` → `__short__.branch_refs` (version-ordered upsert).
- `inbox-prune`: deletes inbox rows past `INBOX_RETENTION_DAYS` in bounded batches.

Rules: malformed events throw `PoisonEntryError` (acknowledged and logged with entry id and code only, never
the payload); database or network errors propagate so the entry stays pending and another replica reclaims
it. Every loop is a `PollingLoop` with capped backoff and jitter. The blocking stream read has its own Valkey
connection; health probes use another. `/health` reports a stalled loop, `/health/ready` the dependencies.
