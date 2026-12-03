# ADR 0006: CI uses ephemeral service containers for real engines

- Status: Accepted (2026-12-03)

## Context

`CLAUDE.md` asks for integration tests against ephemeral PostgreSQL/Redis/MinIO (e.g. Testcontainers).

## Decision

GitHub Actions jobs start PostgreSQL 18, Valkey 8 and SeaweedFS (S3) as job service containers; locally the
same images run through `infra/docker/compose.dev.yml`. Each integration run creates a fresh,
uniquely named database, bootstraps roles and applies all migrations from scratch. Testcontainers is
not used because it duplicates this and needs Docker-in-Docker on some runners.

## Consequences

Tests read connection settings from environment variables; the same commands run locally and in CI.
