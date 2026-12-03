# ADR 0014: Product access catalogs, access resolution and tenant administration

- Status: Accepted (2026-12-03)
- Plan: `docs/plans/sprint-5-product-enablement-and-hrs.md` (A1–A5)

## Context

First-party products (Suntek-HRS first, then HealthOS) need role-based access control: per product
permissions, roles that can apply to one branch or the whole organization, owner-only and MFA-only
roles, and employees who sign in with a mobile number. V4 §4 keeps identity, organizations and
memberships in the umbrella. V4 §8 keeps permission arrays out of tokens. Products live in their own
repositories and databases and must keep working when another plane is down.

## Decision

1. **Umbrella owns RBAC data; products declare it.** A product ships an **access catalog** (strict
   schema in `@suntek/contracts`): permission keys, system role templates, `ownerOnly` and
   `mfaRequired` flags. Operators upload it (append-only, hashed) and activate it (pinned on the
   product, version-checked). Permissions are stored namespaced `<productKey>:<key>`. System roles
   are materialized per organization lazily, under an advisory lock. Roles a newer catalog drops are
   **retired**: their grants stay in history but grant nothing.
2. **`membership_version` is bumped by the database.** Triggers bump it whenever status, owner or
   admin flags change, or a role grant is added or removed. No code path can forget it.
3. **Products resolve access, they never receive it in tokens.** `POST /_internal/v1/access/resolve`
   (peer assertion; the product comes from the peer) returns the member's permissions and their
   branch scopes for that version. Stale versions get `409` with the current version, suspended
   organizations `403`. `@suntek/access-context` caches answers keyed by
   `org : sha256(sub, sid) : version` (L1 + optional L2), uses single-flight, and applies the R-5
   grace (24 h for reads and low-risk writes; high-risk fails closed). Refusals are never cached
   or graced. A catalog activation invalidates the product's caches through the event stream.
   Because the cache key carries the **token's** version, a stale token would keep hitting its old
   entry. So products also consume `organization.member_changed.v1`: it records the member's new
   minimum version, and every answer below it is refused at once. Such answers are not served from
   L1 or L2 and not used for grace. The fresh window (30 s) bounds staleness if events are lost.
4. **Branch scopes are explicit.** `branchIds: null` means organization-wide. A branch grant never
   covers organization-wide records. Products enforce permissions in the service layer
   (`requirePermission`); hiding UI is never enough.
5. **Tenant administration in the shell.** Owners, and admins (`is_admin`) in an MFA session, manage
   branches (versioned; `closed` is terminal), members and grants under `/v1/me/org/*`. Admins
   cannot change owners or other admins. Nobody changes themselves. Owner-only roles go only to
   owners and only from an owner. Authorization is checked **before** version checks, so a version
   number is never disclosed to someone without rights. Admin rights and MFA roles require the member
   to have a password, so they can enrol a second factor.
6. **Members added by mobile number.** A narrow `security definer` function creates or finds the
   phone identity by lookup hash. The membership starts `invited`. The first OTP sign-in with the
   organization's **company code** activates it and verifies the phone. No invitation secret is ever
   sent by SMS. Owners and admins view and rotate the company code. The tenant role may update only
   that column of its own organization.
7. **Suspension and removal revoke sessions** in the same transaction (security definer function
   scoped to the transaction's tenant context) and publish `sessions.revoked`. The fast-path cache
   is updated after commit.
8. **Gateway product routes are configuration.** `PRODUCT_ROUTES` mounts `/v1/p/{productKey}/` for
   shell tokens with assertion audience `{productKey}-api`. The prefix is rewritten to `/v1/`, so a
   product's `/_internal`, `/_umbrella` and health routes are unreachable from users. Each product
   has its own upstream circuit breaker.
9. **SDK distribution before publishing.** Product repositories install vendored SDK tarballs
   (`scripts/sdk/vendor.mjs`: byte-reproducible, `SHA256SUMS`, pnpm overrides) until the owner
   publishes the SDK. Switching to the registry is a specifier change.

## Consequences

- A product can be added without umbrella code changes: a catalog, a `PRODUCT_ROUTES` entry and a
  peer key.
- A role change takes effect on the member's next request. The stale token is refused with 401
  (`membership_changed`) and the shell refreshes it.
- The access resolve call is on the products' hot path. It is cheap (one indexed query per
  version), cached, and single-flighted. An umbrella outage is covered by the grace window for
  reads and low-risk writes only.
- FORCE RLS applies to view owners too: the member directory view needs an owner policy bound to the
  same transaction-local tenant context.
- E2E tests use a loopback-only SMS sink provider (development and test only) to complete phone
  sign-in.
