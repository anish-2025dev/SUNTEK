# ADR 0010: Entitlement leases, peer service trust and signed outbound webhooks

- Status: Accepted (2026-12-03)

## Context

V4 §1 #6, §10 and gate 4 require zero-stale-write entitlements, a non-blocking outbox relay and
signed webhooks for standalone apps. The owner's answer R-5 grants a 24 h grace for reads and
low-risk writes when the control plane is unreachable, while V4 gate 4 says all mutations fail
closed on stale snapshots. Products call umbrella-api directly (not through the gateway) to resolve
entitlements, so the gateway-only trust model of ADR 0009 needs a second issuer class.

## Decision

1. **Leases:** `POST /_internal/v1/entitlements/resolve` returns an ES256 JWT
   (`typ suntek-lease+jwt`, `iss urn:suntek:umbrella`, `aud` = product key, `sub` = organization)
   carrying state, access, plan, modules, quotas, subscription version, legal hold and maintenance.
   TTL is 300 s (the signer caps it at 15 min). Lease keys are published at
   `/_internal/v1/entitlements/jwks.json` with `kid` overlap rotation.
2. **Peer services:** each product is a trusted issuer bound to **its own** JWKS
   (`PEER_SERVICES_JSON`). Peer assertions are accepted only on `/_internal/` routes (403
   elsewhere), and gateway assertions are refused on `/_internal/` routes. A product can resolve only
   its own `aud`.
3. **Guard (`@suntek/entitlement-guard`):** L1 in-process cache (15 s), then L2 Valkey (fresh for
   30 s, kept for the grace period), then the umbrella. Fetches are single-flight with a failure
   cooldown. Stream events (`subscription.*`, `product.*`) invalidate the cache; product-wide
   invalidation uses epochs, not timestamps. Routes declare their risk: GET is `read`, other methods
   are `high` unless allow-listed as `low`.
4. **Deviation D19 (R-5 vs gate 4):** the grace applies only when the umbrella is **unreachable**. A
   fresh `suspended` or `read_only` lease is enforced immediately. While unreachable, `read` and `low`
   follow the last verified lease for up to 24 h; `high` gets 503 `ENTITLEMENT_UNAVAILABLE`. After
   24 h a read-only lock applies.
5. **Webhooks:**
   - Header: `X-Suntek-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, t + "." + raw body)>`, with
     one `v1` per valid secret and a ±300 s window.
   - Secrets are `whsec_` plus 32 random bytes, encrypted at rest with the endpoint id as AAD, and
     shown once. On rotation the previous secret stays valid for 24 h.
   - Delivery is at-least-once with one row per `(endpoint, event)`.
   - Retries back off at 30 s, 2 m, 10 m, 1 h, 6 h and 24 h (±20 %), then the delivery goes `dead`.
     Operators can redeliver it.
   - SSRF guard: DNS-pinned lookup with per-family block lists, literal-IP check, no redirects, an
     absolute deadline and 64 KiB caps.
   - Private targets are allowed only in local/CI, and the flag is refused at boot when deployed.
6. **SDK distribution:** packages are published to GitHub Packages as `@anish-2025dev/suntek-<name>`
   from `main` only, and consumers alias them back to `@suntek/*`. Every PR packs a dry run with
   SHA-256 checksums. npm provenance is not available for GitHub Packages, so the checksums and the
   main-only workflow provide traceability.

## Consequences

- Products never read `umbrella_db`; a control-plane outage degrades them to read/low-risk for 24 h
  and never allows high-risk writes on unverified state.
- Webhook receivers must deduplicate on `X-Suntek-Event-Id`.
- Moving the packages to an organization scope later changes only the npm aliases.
