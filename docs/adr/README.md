# Architecture Decision Records

ADRs record deliberate departures from, or clarifications of, the V4 master architecture
(`docs/architecture/SUNTEK_UMBRELLA_MASTER_ARCHITECTURE_V4.pdf`). An ADR is immutable once accepted;
supersede it with a new ADR instead of editing it.

| ADR                                                      | Title                                                      | Status   |
| -------------------------------------------------------- | ---------------------------------------------------------- | -------- |
| [0001](0001-monorepo-typescript-pnpm.md)                 | pnpm TypeScript monorepo, Fastify, Kysely, SQL migrations  | Accepted |
| [0002](0002-valkey-instead-of-redis.md)                  | Valkey 8 as the Redis-protocol server                      | Accepted |
| [0003](0003-identity-schema-in-umbrella-db.md)           | Identity in an `identity` schema inside `umbrella_db`      | Accepted |
| [0004](0004-umbrella-rls-role-scoped-policies.md)        | Role-scoped RLS on 15 Umbrella tables                      | Accepted |
| [0005](0005-patient-auth-owned-by-healthos.md)           | Patient authentication owned by HealthOS                   | Accepted |
| [0006](0006-ci-ephemeral-service-containers.md)          | CI uses ephemeral service containers for real engines      | Accepted |
| [0007](0007-subscription-reason-category.md)             | Subscription reason category column                        | Accepted |
| [0008](0008-seaweedfs-for-s3-compatible-dev-storage.md)  | SeaweedFS for S3-compatible dev/CI storage                 | Accepted |
| [0009](0009-gateway-assertions-and-revocation.md)        | Gateway assertions, revocation cache, identity token paths | Accepted |
| [0010](0010-entitlement-leases-peers-webhooks.md)        | Entitlement leases, peer trust, signed webhooks            | Accepted |
| [0011](0011-console-shell-control-plane.md)              | Operator control APIs, pinned manifests, agreements, shell | Accepted |
| [0012](0012-shell-product-loading-and-edge.md)           | Shell product loading with SRI, isolation and the edge     | Accepted |
| [0013](0013-operator-console-commands.md)                | Operator console: idempotent commands, 409 reconciliation  | Accepted |
| [0014](0014-product-access-and-tenant-administration.md) | Product access catalogs, access resolution, tenant admin   | Accepted |
