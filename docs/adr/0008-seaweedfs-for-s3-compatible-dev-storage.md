# ADR 0008: SeaweedFS for S3-compatible development and CI storage

- Status: Accepted (2026-12-03)

## Context

V4 and `CLAUDE.md` name MinIO for local/CI object storage. MinIO stopped distributing community
container images, and on 2026-12-03 the `minio/minio` repository could no longer be pulled from Docker
Hub, so it cannot be relied on for development or CI.

## Decision

Use SeaweedFS (Apache-2.0, `chrislusf/seaweedfs`, pinned version) as the S3-compatible server in
`infra/docker/compose.dev.yml` and CI. The `S3ObjectStore` adapter is unchanged (`flavor: 'generic'`)
and must pass the same `objectStoreConformance` suite as the OCI and Azure adapters.

## Consequences

Wherever V4/`CLAUDE.md` says "MinIO" for dev/CI, read "SeaweedFS S3". Production still uses OCI
Object Storage (S3-compatible API) or Azure Blob Storage behind `IObjectStore`.
