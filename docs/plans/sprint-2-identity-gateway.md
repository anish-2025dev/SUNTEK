# Sprint 2: identity platform and gateway (analysis and plan)

Status: in progress (branch `feature/sprint-2-identity-gateway`, stacked on Sprint 1).

Sources:

- V4 §4, §8, §9 (identity rows), §10 (`revoked:sid`, `rl:*`) and gate 5.
- The package's feature floor (`architecture/ECOSYSTEM_MULTI_REPO_PLAN.md` §3, identity bullets).
- Owner answers Q-8 (TOTP MFA for operators, owners and admins) and R-5.

## 1. Requirements (analysis)

| #   | Requirement                                                                                                                                                                                                                                                                                                              | Source                     |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------- |
| I1  | Operator console login: password (Argon2id) then **mandatory TOTP**. Issues a console access token (`aud umbrella-console`, claims `sid`, `adm`, 15 min) plus a rotating refresh cookie. Sprint 1's admin guard already expects this.                                                                                    | V4 §8, Q-8                 |
| I2  | Customer login (email + password); MFA required when the identity has a confirmed TOTP factor **or** is an owner/admin of any active membership (an owner without a factor must enroll before tokens are issued)                                                                                                         | V4 §9, Q-8                 |
| I3  | Lockout: atomic failure counter; after 5 failures, `423 ACCOUNT_LOCKED` for 15 min; identical response for unknown emails (timing-equalised Argon2 verify against a dummy hash)                                                                                                                                          | V4 §9, package FR-05       |
| I4  | Multiple organization memberships; `GET /me/organizations`; **switch-org** issues an org-scoped session and token (`org_id`, `membership_version`, `aud umbrella-shell`)                                                                                                                                                 | V4 §1 #7, package          |
| I5  | Refresh rotation (RFC 9700). An HttpOnly cookie carries the refresh token. A server `FOR UPDATE` on the session row enforces single use. A replay within 5 s with the same `(old_hash, client_op_id)` returns the recorded **encrypted** successor. Any other reuse revokes the whole family in PostgreSQL **and** Redis | V4 §8                      |
| I6  | Revocation: logout, logout-everywhere, membership removal and org suspension write `revoked_at` in PostgreSQL, then `revoked:sid:*` in Valkey **after commit** (never inside the transaction)                                                                                                                            | V4 §10, CLAUDE.md          |
| I7  | OTP send/verify: atomic attempt cap (`UPDATE … SET attempts = attempts + 1 … RETURNING`), cooldown under a row lock, fail-closed rate limits, SMS sent after commit through `ISmsSender` (fake in tests)                                                                                                                 | V4 §9, package FR-05/FR-11 |
| I8  | Employee sign-in: organization code + mobile + OTP resolves to an identity with an active membership in that organization                                                                                                                                                                                                | package feature floor      |
| I9  | Invite acceptance: token in the POST body only; creates or links the identity; creates the membership (owner invites set `is_owner`)                                                                                                                                                                                     | V4 §9, package FR-04       |
| I10 | TOTP enrollment with recovery codes (hashed, single use); a TOTP step can be used only once (replay guard via `last_used_step`)                                                                                                                                                                                          | Q-8                        |
| I11 | OIDC discovery and JWKS with overlapping `kid`s; ES256 only; `alg=none` and algorithm substitution are rejected                                                                                                                                                                                                          | V4 §8                      |
| I12 | OIDC Authorization Code + PKCE S256 for registered clients: exact `redirect_uri` match, `response_mode=form_post` (keeps the code out of URLs), single-use 60 s codes bound to the verifier                                                                                                                              | V4 §4                      |
| G1  | Gateway BFF: verifies the shell access token (ES256, `iss`, `aud`), checks `revoked:sid` (fails closed if Valkey is down), enforces CSRF (Origin allow-list + `X-Requested-With: suntek-web` on unsafe methods), strips client `X-Auth-*` / `X-Service-Assertion`                                                        | V4 §8                      |
| G2  | Gateway mints an `X-Service-Assertion` (ES256, ≤ 30 s, `aud`, `jti`, `htm`, `htu` path, `body_sha256`, `org_id`, `sid`, `membership_version`); downstream verification lives in `@suntek/service-assertion` with a `jti` replay cache                                                                                    | V4 §8, D3                  |
| P1  | `@suntek/auth-client`: browser single-flight refresh using `navigator.locks` + `BroadcastChannel`, with a fallback for environments without Web Locks                                                                                                                                                                    | V4 §1 #6                   |

## 2. Scalability and performance check

- **Hot paths:**
  - Login: one indexed lookup by `email_lookup_hash`.
  - Refresh: unique `refresh_token_hash` lookup + `FOR UPDATE` on one session row.
  - Gateway: Valkey `EXISTS` per request plus an in-memory JWKS.
- **Indexing:** every new table is indexed on its lookup keys: `token_hash` unique, `(identity_id)`, and expiry indexes for cleanup.
- **Write volume (Q-2 scale: ~15 k staff, refresh every 15 min):** about 17 rotations/s at peak.
- **Rotation table:** `identity.refresh_rotations` is append-only with uuidv7 keys and pruned after 1 day by a bounded cleanup (Sprint 3 worker).
- **Argon2id cost:** about 50 ms per verify (m=19 MiB, t=2, p=1, per OWASP 2025). Bounded by a per-email + per-IP sliding-window limit (fails closed).
- **No network I/O inside transactions:**
  - SMS and Redis revocation writes happen after commit.
  - Argon2 hashing runs before the transaction opens.
  - TOTP and field encryption are local CPU.
- **Pools:** identity-api uses `umbrella_auth_svc` with pool max 10. Redis clients fail fast (500 ms command timeout, no offline queue).

## 3. Schema (migration 0007, expand-only)

All changes are expand-only (new tables and nullable columns); nothing existing is altered destructively.

- `identity.totp_factors` (identity_id PK/FK, secret_ciphertext, confirmed_at, last_used_step).
- `identity.recovery_codes` (uuidv7, identity_id, code_hash unique, used_at).
- `identity.refresh_rotations` (uuidv7, sid, family_id, old_hash, client_op_id, successor_ciphertext, created_at; unique `(old_hash, client_op_id)`).
- `identity.authorization_codes` (code_hash PK, client_id, identity_id, sid, redirect_uri, code_challenge, nonce, scope, expires_at, consumed_at).
- `identity.mfa_challenges` (uuidv7, identity_id or admin_id, purpose, attempts, expires_at, consumed_at): short-lived password→MFA bridge whose id is returned in the body.
- `identity.platform_admins.mfa_last_used_step` (nullable bigint).
- `umbrella.organizations.org_code`, only if no such column exists yet (to check).
- Grants: `umbrella_auth_svc` gets the minimum DML on these tables, append-only where possible.

## 4. Test plan

**Unit:**

- TOTP against the RFC 6238 vectors.
- PKCE S256 against the RFC 7636 vector.
- Cookie/CSRF helpers, the assertion claim builder and the lockout policy.

**Integration (real PG 18 + Valkey):**

- Every endpoint's happy path and its negatives.
- Lockout returns 423.
- Unknown email and wrong password return the same response.
- MFA bypass attempts: no MFA → no tokens; TOTP replay rejected; recovery code used once.
- Refresh reuse after the grace window → whole family revoked, Redis keys present.
- Revoked sid → the gateway returns 401 on the next request (**gate 5**).
- Forged `X-Auth-*` is stripped.
- Assertion `jti` replay rejected, body hash mismatch rejected, expired assertion rejected.
- PKCE: wrong verifier, a reused code and a mismatched redirect are all rejected.

**Concurrency:**

- 10 parallel refreshes with the same token and the same op id → one rotation, all callers get the same successor.
- Different op ids → family revoked.
- 10 parallel wrong passwords → counter = 10.
- 10 parallel OTP verifies → attempts never exceed the cap.
- Parallel OTP sends → one code.

**Failure mode:** Valkey down → the gateway returns 503 (fail closed), login is rate-limited closed (503), and refresh still works because PostgreSQL is the source of truth while the revocation write is retried later.

**E2E:** the Docker images of identity-api and gateway-bff boot; Playwright runs login → MFA → switch-org → refresh → logout against them.

## 5. Rollback

All changes are additive: new services, new tables and new nullable columns. Rolling back means not deploying the new images. Sprint 1 behaviour is unchanged (the admin guard reads the same tables).

## 6. Deviations recorded

| #   | Deviation                                                                                                                                                                                                                                                         |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D17 | The gateway also enforces the `revoked:sid` check for console tokens, while umbrella-api keeps its own DB session check (defence in depth)                                                                                                                        |
| D18 | mTLS between the gateway and downstream services is a deployment concern (Caddy/OCI certificates, Sprint 7). In Sprint 2 the signed assertion is enforced, and the mTLS client identity is checked when a trusted proxy header from the TLS terminator is present |
