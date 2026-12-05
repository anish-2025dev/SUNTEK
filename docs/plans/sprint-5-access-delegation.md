# Sprint 5 — company-managed access (plan, saved before implementation, 2026-12-05)

Builds on ADR 0014 (product access catalogs and tenant administration). Each company decides itself
who can see and do what in its products. Suntek's operators only appoint the people inside a company
who may hand out access, alongside the owner.

## 1. Owner decisions (2026-12-05)

1. **Access managers are appointed by the Umbrella admin (operator console) and by the company
   owner.** The operator names a member by user id or by verified email. The owner always holds every
   right; access managers can never appoint other access managers.
2. **Managing access is separate from seeing data.** An access manager manages members, roles and
   grants, but holds no product permission unless a role gives them one. This replaces today's
   behaviour, where an admin holds every non-owner-only permission (salaries included).
3. **Access managers are company-wide or limited to chosen branches.** A branch access manager grants
   and revokes only for their branches.
4. **Companies build their own roles and can also tick permissions on one person.** Both appear in one
   "who can do what" view.

Defaults taken (stated to the owner, reversible):

- **Sensitive permissions.** A catalog may mark a permission `sensitive` (HRS: `payroll.*`). Only the
  owner and company-wide access managers can grant those, and every role that holds one requires a
  second factor (MFA) at sign-in. Branch access managers cannot grant them.
- **Nobody changes their own access.** This rule exists today and is kept.
- **Owner-only permissions** (e.g. payroll approval) stay with owners, as today.
- **Per-person ticks are stored as a personal role.** It is bound to that one member and hidden from
  the role list. There is one resolution path, one audit trail and one revocation path.

## 2. Model

- **`organization_access_managers`**:
  - `(organization_id, membership_id, branch_id null = company-wide)`;
  - `appointed_by_kind` `owner | operator`, `appointed_by` (identity), `created_at`;
  - unique per (membership, branch); FORCE RLS for the tenant role, plus a narrow grant for the
    operator role;
  - the `membership_version` trigger is extended to these rows, so a change takes effect on the
    member's next request.
- **`roles`** gains:
  - `kind`: `system | custom | personal`;
  - `description`, `version`, `created_by`, `updated_at`;
  - `personal_membership_id` (personal roles only);
  - checks: a personal role names its member, the other kinds do not; custom keys are `custom.<slug>`
    and personal keys are `personal.<membership>`.
- **`role_permissions`** for custom and personal roles:
  - a trigger refuses a permission of another product, an owner-only permission and a key not in the
    product's active catalog;
  - editing a custom role bumps `membership_version` for every holder in the same short transaction
    (one set-based `UPDATE`).
- **`mfa_required`** on custom and personal roles is derived: true when the role holds a sensitive
  permission (trigger).
- **Catalog contract**: an optional `sensitive: boolean` on permissions in `@suntek/contracts`
  (`productAccessCatalog` stays strict). It is vendored to the products before they use it.

Expand and contract:

1. Add the tables and columns.
2. Backfill: every current admin becomes a company-wide access manager (`appointed_by_kind = owner`).
3. Switch resolution.
4. The `is_admin` column stays read-only for one release, then is dropped.

**Behaviour change:** existing admins stop holding product permissions. Before the switch, an owner
can give them a role. The release notes say so, and a one-time list shows which admins had no role.

## 3. Resolution (`resolveAccess`)

- Owners: unchanged.
- Everyone else: the union of their unexpired, unretired system, custom and personal role grants
  (organization-wide or per branch). Owner-only keys count only for owners, and keys missing from the
  active catalog are ignored, as today.
- Access manager status grants **no** product permission. It is returned as a separate field
  (`accessManager: { branchIds: null | string[] }`) for the shell, not for product checks.

## 4. API

**Tenant** (`/v1/me/org/*`, MFA session; for owners and access managers):

- Members:
  - list and invite: branch managers see the member directory (names only) and may invite;
  - suspend and remove: company-wide managers and owners only.
- Custom roles: `GET`/`POST /roles`, `PATCH /roles/:id` (version-checked), `POST /roles/:id/retire`.
  Company-wide managers and owners only, because a role applies on every branch.
- Grants, given and revoked within the grantor's branches:
  - `POST`/`revoke` on members' roles, unchanged in shape and now accepting custom roles;
  - `PUT /members/:id/permissions` (per-person ticks: product, keys, branch, expiry) creates or
    updates the personal role.
- `GET /access` gives "who can do what": members × roles × branches, keyset by member, filterable by
  permission ("who can see salaries").
- Access managers: owners appoint and remove (`/access-managers`).

**Operator console** (`/v1/operator/organizations/:id/access-managers`):

- appoint by membership id, identity id or verified email of an existing member (404 otherwise; no
  account is created);
- list and revoke;
- operator role and reason required; audited.

## 5. Escalation rules (each one has a failing test first)

- No self-grant, self-revoke or self-appointment.
- Access managers cannot appoint access managers or change owners. They cannot change another access
  manager's grants either.
- A branch manager cannot grant company-wide or on another branch. They cannot revoke a grant outside
  their branches or grant a sensitive permission.
- Nobody but an owner grants an owner-only permission. Custom and personal roles cannot hold one.
- Authorization is checked before version checks (no version oracle), as today.

## 6. Tests

- **Migration and schema:**
  - the backfill;
  - role kind shape checks;
  - the role-permission trigger refusing another product's, owner-only and unknown keys;
  - the derived MFA flag;
  - version bumps for holders on a role edit and on access-manager changes.
- **RLS:** tenant A vs B on access managers, custom roles and personal roles; the operator path
  touches nothing but access-manager rows.
- **Concurrency:**
  - parallel grants of the same role → one row;
  - a role edit racing a grant → the holder's version is bumped either way;
  - parallel appointments → one row.
- **Resolution:**
  - an access manager without roles holds no product permission;
  - a personal role combines with custom and system roles;
  - a retired role grants nothing;
  - an expired grant grants nothing.
- **Escalation:** every rule in §5, as 403 or 404 per ADR 0014.
- **E2E:**
  1. The operator appoints an access manager by email.
  2. The manager builds an "Accounts" role and gives it to one person for one branch.
  3. That person sees payroll on that branch only.
  4. A branch manager is refused a sensitive permission.
  5. A revocation takes effect on the next request.

## 7. Slices

- **A-1:** schema, backfill, resolution switch, contract `sensitive`; schema, RLS and resolution
  tests.
- **A-2:** tenant API (custom roles, personal ticks, grant rules, access view, owner appointments);
  escalation and concurrency tests.
- **A-3:** operator API and console page; shell "People & access" pages; E2E.
- **HRS follow-up:** vendor the new contract and mark `payroll.*` sensitive in the HRS catalog. No HRS
  code changes are needed: products keep calling `requirePermission`.

Rollback: each slice is additive until the `is_admin` drop. Reverting A-1 restores the previous
resolution (admins hold permissions again) without data loss.
