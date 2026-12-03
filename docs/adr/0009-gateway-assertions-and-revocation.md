# ADR 0009: Gateway assertions, revocation cache and identity token paths

- Status: Accepted (2026-12-03)

## Context

V4 §8 requires downstream services to trust only the gateway: mTLS caller identity plus a short-lived
ES256 assertion bound to the request, and to strip client `X-Auth-*` headers. Sprint 2 builds the
identity platform and the gateway before any deployment environment (and its certificates) exists.

## Decision

1. **Assertion format** (`@suntek/service-assertion`): ES256, `typ suntek-assertion+jwt`, ≤ 30 s,
   `iss` (gateway), `aud` (downstream service), `sub`, `jti`, `htm`, `htu` (path + query exactly as
   forwarded), `bsh` (SHA-256 of the exact body bytes), plus `sid`, `org_id`, `membership_version`
   and `adm` when present. The gateway forwards raw bytes and never re-serialises bodies;
   downstreams hash the raw bytes captured before parsing (`captureRawBody`).
2. **Single use:** downstreams record each `jti` in Valkey (`jti:{service}:*`, `SET NX PX`). If
   Valkey is unreachable the request fails closed (503).
3. **Defence in depth (D17):** the gateway checks `revoked:sid:*` on every protected request (503 if
   Valkey is down); umbrella-api additionally keeps its PostgreSQL session check and requires the
   assertion's `sid` to equal the bearer's `sid`.
4. **mTLS (D18):** terminated by the deployment's proxy (Sprint 7). Until then the assertion is the
   enforced control, and `SERVICE_ASSERTION_MODE=required` is mandatory in every deployed
   environment (configuration refuses to start otherwise).
5. **Identity passthrough:** `/v1/identity/*`, `/oauth2/*` and `/.well-known/*` are proxied to
   identity-api without assertions; identity-api authenticates callers itself and owns the
   `__Host-` cookies.
6. **One policy for every token path:** password, MFA, enrollment, OTP, switch-org, refresh, OIDC
   authorize and token all apply the same membership, organization-status and MFA rules.

## Consequences

- Downstream services cannot be called directly with a stolen bearer token alone; E2E proves it.
- Gateway public keys reach downstreams as configuration (`GATEWAY_JWKS_JSON`) with overlapping
  `kid`s during rotation; identity keys reach the gateway through its JWKS endpoint (cached, 2 s
  timeout, 30 s cooldown).
- A Valkey outage stops protected traffic and sign-in (fail closed) but not health checks.
