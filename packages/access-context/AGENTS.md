# packages/access-context — product-side RBAC resolution

Read `docs/plans/sprint-5-product-enablement-and-hrs.md` (A2/A3) before changing anything.

- Umbrella owns all RBAC data. Products never read permissions from tokens: they resolve the verified
  caller (`org`, opaque `sub`, `sid`, `membership_version` from the gateway assertion) through
  `AccessResolver.resolve(principal, risk)`.
- Cache key = `org : sha256(sub\0sid)[0:32] : membership_version` (no raw identifiers). Role and
  privilege changes bump the version in the database, so they are never served from cache.
- L1 in-process (fresh 30 s, bounded), optional L2 (`TtlCache`, kept for the grace), then
  `HttpAccessSource` (peer assertion → umbrella-api `/_internal/v1/access/resolve`, 2 s timeout,
  single-flight, failure cooldown).
- R-5: while Umbrella is unreachable, `read`/`low` use the last answer < 24 h; `high` → 503
  `DEPENDENCY_UNAVAILABLE`. Refusals (401, 409 membership changed, 403 organization suspended) are
  never cached or graced.
- `handleEvent` on `product.access_catalog_activated.v1` for this product invalidates everything;
  on `organization.member_changed.v1` it records the member's new minimum version, so stale tokens
  are refused at once (never served from L1/L2 or graced). Tail `stream:umbrella-events` per replica.
- Fresh window 30 s: the upper bound on revocation delay if stream events are lost.
- Enforce with `requirePermission(ctx, key, branchId?)` in the service layer. A branch grant never
  covers organization-wide records; list queries use `branchScope` from `@suntek/contracts`.
