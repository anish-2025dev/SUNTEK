#!/usr/bin/env bash
# Boots the __SHORT__ plane for the E2E gate: __short___db from scratch, then the __short__-api and __short__-worker images
# (tag $1) on the host network next to the compose stack. Umbrella's internal API is the contract stub
# the Playwright suite serves on 127.0.0.1:__STUB_PORT__.
set -euo pipefail
TAG="${1:?image tag}"
pnpm db:bootstrap && pnpm db:migrate
docker rm -f __short__-api __short__-worker >/dev/null 2>&1 || true
docker run -d --name __short__-api --network host \
  -e APP_ENV=test -e PORT=__API_PORT__ -e __SHORT___API_DB_URL -e __SHORT___REDIS_URL \
  -e GATEWAY_ISSUER="$E2E_GATEWAY_ISSUER" -e GATEWAY_JWKS_JSON \
  -e UMBRELLA_INTERNAL_URL=http://127.0.0.1:__STUB_PORT__ -e __SHORT___PEER_KEY_PEM -e __SHORT___PEER_KID \
  -e UMBRELLA_LEASE_JWKS_JSON \
  "__PRODUCT_KEY__/__short__-api:$TAG" >/dev/null
docker run -d --name __short__-worker --network host \
  -e APP_ENV=test -e PORT=__WORKER_PORT__ -e __SHORT___WORKER_DB_URL -e __SHORT___REDIS_URL -e CONSUMER_NAME=e2e-1 \
  "__PRODUCT_KEY__/__short__-worker:$TAG" >/dev/null
for url in http://127.0.0.1:__API_PORT__/health/ready http://127.0.0.1:__WORKER_PORT__/health/ready; do
  ok=
  for _ in $(seq 1 30); do curl -fsS "$url" >/dev/null 2>&1 && { ok=1; break; }; sleep 1; done
  [[ -n "$ok" ]] || { docker logs __short__-api 2>&1 | tail -50; docker logs __short__-worker 2>&1 | tail -50; exit 1; }
done
echo "__short__-api and __short__-worker ready"
