# AGENTS.md

Agents and engineers follow [`CLAUDE.md`](CLAUDE.md) (the ecosystem constitution plus the __SHORT__ rules in §9).
Start every session with [`docs/PROJECT_CONTEXT.md`](docs/PROJECT_CONTEXT.md), then the `AGENTS.md` of the
area you touch:

- [`apps/__short__-api/AGENTS.md`](apps/__short__-api/AGENTS.md): HTTP API and request pipeline.
- [`apps/__short__-worker/AGENTS.md`](apps/__short__-worker/AGENTS.md): event consumers and background jobs.
- [`packages/__short__-db/AGENTS.md`](packages/__short__-db/AGENTS.md): migrations, roles, RLS, isolation matrix.
- [`packages/product-__short__-ui/AGENTS.md`](packages/product-__short__-ui/AGENTS.md): shell module and access catalog.

## Local commands (the same ones CI runs)

```bash
eval "$(scripts/ci/stack-env.sh)"            # throwaway credentials for the local stack
docker compose -f infra/docker/compose.dev.yml up -d --wait
node scripts/verify-vendor.mjs && pnpm install --frozen-lockfile
pnpm lint && pnpm format:check && pnpm typecheck && pnpm deps:check
pnpm test && pnpm test:integration
pnpm openapi && git diff --exit-code -- docs/openapi
pnpm db:bootstrap && pnpm db:migrate
for app in __short__-api __short__-worker; do docker build -f apps/$app/Dockerfile -t __PRODUCT_KEY__/$app:e2e .; done
scripts/ci/e2e-boot.sh e2e && pnpm e2e
scripts/dr/backup-restore-drill.sh "$__SHORT___DB_NAME"
```

Behind a TLS-inspecting proxy, add `--secret id=extra_ca,src=<ca.pem>` to `docker build`.

## Refreshing the Suntek SDK

The SDK is vendored from a pinned SUNTEK commit until the owner publishes it to GitHub Packages. From a
clean SUNTEK checkout at the wanted commit (normally `dev`):

```bash
pnpm -r --filter "./packages/*" build && node scripts/sdk/vendor.mjs ../__PRODUCT_KEY__
```

`vendor.mjs` also syncs the `@suntek/*` entries of `pnpm.overrides` in the root `package.json`. Run
`pnpm install`, and commit the vendor directory, `package.json` and `pnpm-lock.yaml` together. Never edit a
tarball by hand: `scripts/verify-vendor.mjs` (first step of every CI job and image build) rejects it.
