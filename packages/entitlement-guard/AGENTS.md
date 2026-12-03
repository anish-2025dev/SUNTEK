# packages/entitlement-guard — product-side entitlement enforcement

Read `docs/plans/sprint-3-events-entitlements-webhooks.md` (E3–E5, A1–A2) before changing anything.

- `EntitlementGuard.check(orgId, risk)` → `decide` (R-5): fresh lease → its access, immediately;
  Umbrella unreachable and lease < 24 h → `read`/`low` follow it, `high` → 503
  `ENTITLEMENT_UNAVAILABLE`; older or none → read-only lock (reads only if the last lease allowed them).
- Caches: L1 in-process (15 s, bounded LRU), L2 `TtlCache` in the product plane's own Valkey namespace
  (fresh ≤ 30 s, kept for the grace), then `HttpLeaseSource` (peer assertion → umbrella-api
  `/_internal/v1/entitlements/resolve`, 2 s timeout, single-flight, failure cooldown).
- Every lease is verified (ES256, `typ suntek-lease+jwt`, `iss`, `aud` = product key, `sub` = org).
- Invalidate from `stream:umbrella-events` with `StreamTail` (broadcast per replica) →
  `guard.handleEvent(fields)`.
- Route risk: `riskFor(method, config.risk)`; mutations are `high` unless declared `low`. Worker
  commits use `high`. `purgeAllowed` always asks Umbrella; an unknown legal hold refuses the purge.
