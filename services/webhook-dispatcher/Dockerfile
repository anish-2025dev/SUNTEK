# syntax=docker/dockerfile:1.7
# Multi-arch (linux/amd64, linux/arm64) image for the webhook dispatcher worker. Build from the repository root:
#   docker build -f services/webhook-dispatcher/Dockerfile .
FROM node:22.23-alpine3.24 AS build
WORKDIR /repo
RUN corepack enable
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc tsconfig.base.json ./
COPY packages ./packages
COPY services/webhook-dispatcher ./services/webhook-dispatcher
# Optional extra CA for builds behind a TLS-inspecting proxy: --secret id=extra_ca,src=<pem>.
# Never stored in the image; absent in CI.
RUN --mount=type=secret,id=extra_ca,required=false \
    if [ -f /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi \
 && pnpm install --frozen-lockfile --filter "@suntek/webhook-dispatcher..." \
 && pnpm --filter "@suntek/webhook-dispatcher..." run build \
 && pnpm --filter @suntek/webhook-dispatcher deploy --legacy --prod /out \
 && rm -rf /out/src /out/tests /out/scripts

# Distroless runtime: no shell, no package manager, no npm; runs as uid 65532 (nonroot).
FROM gcr.io/distroless/nodejs22-debian13:nonroot AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=65532:65532 /out ./
USER 65532:65532
EXPOSE 4500
HEALTHCHECK --interval=15s --timeout=3s --retries=3 \
  CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:4500/health').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["dist/server.js"]
