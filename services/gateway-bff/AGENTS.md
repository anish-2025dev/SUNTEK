# services/gateway-bff — Browser-facing gateway (BFF)

Read `docs/plans/sprint-2-identity-gateway.md` §8 and ADR 0009 before changing anything here.

- No database. Valkey as the `gateway` ACL user (read `revoked:*` only).
- Route table (`src/routes-table.ts`): longest prefix wins. `passthrough` routes (identity-api)
  carry no assertion; `protected` routes require a user token of the route's audience and its
  required claims, then get a freshly minted `X-Service-Assertion`.
- Fail closed: an unreachable Valkey or identity JWKS returns 503, never a pass.
- Strip every client `X-Auth-*`, `X-Service-Assertion*`, `X-Forwarded-*`, `Forwarded`,
  `X-Real-IP` and hop-by-hop header before forwarding; set our own `X-Forwarded-For/Proto`.
- Bodies are forwarded byte-for-byte (buffer parser, 1 MiB) so the assertion body hash matches.
- Reject ambiguous paths (`..`, `//`, encoded separators) with 404 before routing. Test them over a
  real socket: `inject()`/`fetch()` normalise dot segments.
- Upstream calls: timeout, no redirects, response size cap, per-upstream circuit breaker; never
  retry non-idempotent requests. 504 `UPSTREAM_TIMEOUT` / 503 when the circuit is open.
- First-party products are data, not code (plan sprint-5 A4): `PRODUCT_ROUTES` JSON
  `[{productKey, upstream}]` mounts `/v1/p/{productKey}/…` with shell tokens (`sid`, `org_id`,
  `membership_version` required) and assertion audience `{productKey}-api`. The prefix is rewritten to
  `/v1/`, so users can never reach a product's `/_internal`, `/_umbrella` or health routes; the
  assertion binds the rewritten path. Unknown products → 404. Each product has its own upstream and
  circuit breaker, so a product outage never affects other routes. Entitlements and permissions are
  enforced by the product (`entitlement-guard`, `access-context`), never by the gateway.
