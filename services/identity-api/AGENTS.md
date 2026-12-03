# services/identity-api — Shared identity platform (OIDC, sessions, MFA)

Read `docs/plans/sprint-2-identity-gateway.md` (requirements I1–I12) before changing anything here.

- Layering: `routes` (Zod schemas, CSRF, cookies) → `service` (rules, transactions) → `repository`.
- Database: `umbrella_db` as `umbrella_auth_svc` only (identity schema plus read-only
  organization/membership lookups). Never a tenant or control role.
- Valkey: the `identity` ACL user (`revoked:*`, `rl:identity:*`, `jti:identity:*`). Rate limits fail
  **closed** (503) when Valkey is down; revocation writes happen **after commit** with bounded
  retries, and the `identity.sessions_revoked.v1` outbox event is the durable fallback.
- Never inside a DB transaction: Argon2 hashing, SMS, Valkey, HTTP, signing.
- Every token-issuing path (password, MFA, enrollment, OTP, switch-org, refresh, OIDC authorize and
  token) must apply the same policy: membership active, organization active, MFA required for
  owners/admins (Q-8). Add a regression test for each new path.
- Refresh rotation goes only through `rotateRefreshToken` (row lock, consumed-token ledger, 5 s
  idempotent replay by `Idempotency-Key`, reuse revokes the family).
- Cookies: `__Host-` names, HttpOnly, Secure, Path=/; operator and organization cookies are Strict,
  the identity SSO cookie is Lax. Cookie-authenticated endpoints call `assertCsrf`.
- Secrets never in URLs: invite tokens, OTPs, codes and passwords go in POST bodies; the OIDC code
  goes back by `form_post`.
- Identical responses for unknown accounts (401, dummy Argon2 verify; OTP decoy challenge ids).
- Regenerate `docs/openapi/identity-api.json` with `pnpm --filter @suntek/identity-api openapi`.
- The Docker build stage must stay glibc (Debian): `@node-rs/argon2` ships per-libc binaries.

## Endpoints

| Method | Path                                                          | Auth                       |
| ------ | ------------------------------------------------------------- | -------------------------- |
| POST   | `/v1/identity/operator/login`, `/operator/mfa`                | none (password, then TOTP) |
| POST   | `/v1/identity/operator/refresh`, `/operator/logout`           | `__Host-suntek_op`         |
| POST   | `/v1/identity/auth/login`, `/auth/mfa/verify`                 | none                       |
| POST   | `/v1/identity/auth/mfa/enroll`, `/auth/mfa/enroll/confirm`    | enrollment challenge       |
| GET    | `/v1/identity/me/organizations`                               | identity bearer            |
| POST   | `/v1/identity/auth/switch-org`                                | identity bearer            |
| POST   | `/v1/identity/auth/session/refresh`, `/auth/refresh`          | identity / org cookie      |
| POST   | `/v1/identity/auth/logout`                                    | cookies (optional)         |
| POST   | `/v1/identity/auth/otp/send`, `/auth/otp/verify`              | none (employee sign-in)    |
| POST   | `/v1/identity/invites/inspect`, `/invites/accept`             | invite token in body       |
| GET    | `/.well-known/openid-configuration`, `/.well-known/jwks.json` | none                       |
| GET    | `/oauth2/authorize` (PKCE S256, form_post)                    | identity cookie            |
| POST   | `/oauth2/token` (authorization_code, refresh_token)           | public client + PKCE       |
