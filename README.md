# Suntek Ecosystem

Multi-tenant, multi-product B2B SaaS: one **Umbrella Control Plane** and shared **Identity/OIDC (ES256)**
governing first-party products (Suntek-HRS, HealthOS) and standalone apps.

- Architecture (source of truth): [`docs/architecture/SUNTEK_UMBRELLA_MASTER_ARCHITECTURE_V4.pdf`](docs/architecture/SUNTEK_UMBRELLA_MASTER_ARCHITECTURE_V4.pdf)
- What is built, decisions and open questions: [`docs/PROJECT_CONTEXT.md`](docs/PROJECT_CONTEXT.md)
- Engineering rules: [`CLAUDE.md`](CLAUDE.md) · ADRs: [`docs/adr`](docs/adr/README.md) · Roadmap: [`docs/roadmap.md`](docs/roadmap.md)

## Layout

```
apps/        browser apps (Sprint 4+)
services/    umbrella-api (+ identity-api, gateway-bff, outbox-relay, ... in later sprints)
products/    isolated product planes (Sprint 5+)
packages/    @suntek/* SDKs: contracts, key-signer, crypto-kit, tenant-db, db-migrate, object-store
infra/       docker compose (PostgreSQL 18, Valkey 8, SeaweedFS S3)
e2e/         Playwright acceptance suite
scripts/     CI helpers and the backup/restore drill
```

## Local development

Requirements: Node 22 (`>=22.12`), pnpm 10 (`corepack enable`), Docker.

```bash
pnpm install
```

```bash
cp .env.example .env   # then replace every change-me value
```

```bash
docker compose -f infra/docker/compose.dev.yml --env-file .env up -d --wait
```

```bash
set -a && . ./.env && set +a && pnpm db:bootstrap && pnpm db:migrate
```

```bash
pnpm dev   # umbrella-api on :4100 (GET /health, /ready, /openapi.json)
```

Generate local key material for `.env` (never commit it):

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```

## Checks (same commands as CI)

```bash
pnpm lint && pnpm format:check && pnpm typecheck && pnpm deps:check && pnpm test && pnpm build
```

```bash
set -a && . ./.env && set +a && pnpm test:integration
```

```bash
semgrep scan --config .semgrep --error --metrics=off && gitleaks git . --redact && pnpm audit --audit-level=high
```

CI runs seven gates (`.github/workflows/ci.yml`); CD publishes multi-arch images to GHCR with
provenance attestations (`.github/workflows/cd.yml`).

## Git workflow

`feature/*` or `fix/*` → pull request into `dev` → `qa` (staging) → `main` (release tags). Conventional
commits. Never push directly to `dev`, `qa` or `main`.
