# packages/ — shared SDKs (`@suntek/*`)

- Packages form an acyclic graph and never import from `apps/`, `services/` or `products/`
  (enforced by dependency-cruiser in CI).
- `contracts` has no runtime dependencies beyond `zod`; every other package may depend on it.
- Every exported function has unit tests; security-sensitive code (signing, encryption, tenant context)
  also has negative tests.
- Packages: `contracts` (error envelope, codes, events, redaction), `key-signer` (`ISigner`, ES256),
  `crypto-kit` (`ISecretProvider`, envelope encryption, lookup hashes), `entitlement-guard` (R-5
  entitlement decisions, leases, invalidation), `worker-kit` (polling loops,
  worker health server), `tenant-db` (bounded pools,
  `withTenant`), `db-migrate` (forward-only SQL migrations).
