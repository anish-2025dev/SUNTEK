# ADR 0002: Valkey 8 as the Redis-protocol server

- Status: Accepted (2026-12-03)

## Context

V4 names "Redis 7.4 / Valkey". Redis 7.4+ ships under RSALv2/SSPLv1; Valkey (Linux Foundation, BSD-3)
is protocol-compatible including Streams, ACLs and Lua.

## Decision

Development, CI and self-hosted deployments run Valkey 8. Code uses `ioredis` and only
Redis-protocol features common to both, so Azure Managed Redis remains a valid target.

## Consequences

Lua scripts and Streams commands are tested against Valkey in CI.
