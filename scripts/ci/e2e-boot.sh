#!/usr/bin/env bash
# Boots umbrella-api, identity-api, gateway-bff, outbox-relay and webhook-dispatcher containers against the compose stack, builds
# the workspace shell and serves it through the Caddy edge, and creates throwaway E2E operators. Expects the variables from scripts/ci/stack-env.sh in the environment.
# Usage: scripts/ci/e2e-boot.sh [image-tag]   (writes E2E_*_TOTP_URI to $GITHUB_ENV or stdout)
set -euo pipefail
TAG="${1:-e2e}"
GW=http://127.0.0.1:4300
ID=http://127.0.0.1:4200
# Browser apps run on localhost origins: Chromium accepts the Secure `__Host-` cookies there.
SHELL_ORIGIN=http://localhost:8080
CONSOLE_ORIGIN=http://localhost:8081
for svc in umbrella-api identity-api gateway-bff outbox-relay webhook-dispatcher edge; do
  docker rm -f "$svc" >/dev/null 2>&1 || true
done
# Agreement storage (SeaweedFS in CI; deployed buckets come from infrastructure).
pnpm --filter @suntek/object-store exec node scripts/ensure-bucket.mjs suntek-umbrella >/dev/null
docker run -d --name umbrella-api --network host \
  -e APP_ENV=test -e PORT=4100 -e LOG_LEVEL=info \
  -e UMBRELLA_DB_URL -e UMBRELLA_TENANT_DB_URL \
  -e IDENTITY_ISSUER="$ID" -e IDENTITY_JWKS_JSON \
  -e SERVICE_ASSERTION_MODE=required -e GATEWAY_ISSUER="$GW" -e GATEWAY_JWKS_JSON \
  -e UMBRELLA_REDIS_URL="$REDIS_URL" \
  -e SUNTEK_DATA_KEYS -e SUNTEK_ACTIVE_DATA_KEY -e SUNTEK_LOOKUP_KEY \
  -e UMBRELLA_LEASE_KEY_PEM -e UMBRELLA_LEASE_KID -e PEER_SERVICES_JSON \
  -e WEBHOOK_ALLOW_PRIVATE_TARGETS=true \
  -e S3_ENDPOINT -e S3_ACCESS_KEY -e S3_SECRET_KEY -e UMBRELLA_S3_BUCKET=suntek-umbrella \
  "suntek/umbrella-api:$TAG" >/dev/null
docker run -d --name identity-api --network host \
  -e APP_ENV=test -e PORT=4200 -e LOG_LEVEL=info \
  -e IDENTITY_DB_URL -e IDENTITY_REDIS_URL -e IDENTITY_ISSUER="$ID" \
  -e IDENTITY_SIGNING_KEY_PEM -e IDENTITY_SIGNING_KID \
  -e SUNTEK_DATA_KEYS -e SUNTEK_ACTIVE_DATA_KEY -e SUNTEK_LOOKUP_KEY \
  -e ALLOWED_ORIGINS="$GW,$SHELL_ORIGIN,$CONSOLE_ORIGIN" -e COOKIE_SECURE=true \
  -e SMS_PROVIDER=sink -e SMS_SINK_URL=http://127.0.0.1:4620/sms \
  "suntek/identity-api:$TAG" >/dev/null
docker run -d --name gateway-bff --network host \
  -e APP_ENV=test -e PORT=4300 -e LOG_LEVEL=info \
  -e GATEWAY_REDIS_URL -e IDENTITY_ISSUER="$ID" -e IDENTITY_JWKS_URL="$ID/.well-known/jwks.json" \
  -e IDENTITY_UPSTREAM_URL="$ID" -e UMBRELLA_UPSTREAM_URL=http://127.0.0.1:4100 \
  -e GATEWAY_ISSUER="$GW" -e GATEWAY_ASSERTION_KEY_PEM -e GATEWAY_ASSERTION_KID \
  -e ALLOWED_ORIGINS="$GW,$SHELL_ORIGIN,$CONSOLE_ORIGIN" \
  -e PRODUCT_ROUTES='[{"productKey":"e2e-stub","upstream":"http://127.0.0.1:4613"}]' \
  "suntek/gateway-bff:$TAG" >/dev/null
docker run -d --name outbox-relay --network host \
  -e APP_ENV=test -e PORT=4400 -e LOG_LEVEL=info -e WORKER_DB_URL -e UMBRELLA_REDIS_URL="$REDIS_URL" \
  -e RELAY_IDLE_POLL_MS=200 \
  "suntek/outbox-relay:$TAG" >/dev/null
docker run -d --name webhook-dispatcher --network host \
  -e APP_ENV=test -e PORT=4500 -e LOG_LEVEL=info -e WORKER_DB_URL -e UMBRELLA_REDIS_URL="$REDIS_URL" \
  -e SUNTEK_DATA_KEYS -e SUNTEK_ACTIVE_DATA_KEY -e SUNTEK_LOOKUP_KEY \
  -e WEBHOOK_ALLOW_PRIVATE_TARGETS=true -e WEBHOOK_EXTRA_CA_PEM="$E2E_WEBHOOK_CERT_PEM" \
  -e SENDER_IDLE_POLL_MS=200 \
  "suntek/webhook-dispatcher:$TAG" >/dev/null
# Edge: the shell and console bundles plus same-origin API and product-UI proxies (stub products in E2E).
pnpm --filter @suntek/workspace-shell-web --filter @suntek/umbrella-console-web build >/dev/null
docker run -d --name edge --network host \
  -e SHELL_ADDRESS=:8080 -e CONSOLE_ADDRESS=:8081 -e GATEWAY_UPSTREAM=127.0.0.1:4300 \
  -v "$PWD/infra/caddy/Caddyfile:/etc/caddy/Caddyfile:ro" \
  -v "$PWD/infra/caddy/products.e2e:/etc/caddy/products:ro" \
  -v "$PWD/apps/workspace-shell-web/dist:/srv/workspace-shell:ro" \
  -v "$PWD/apps/umbrella-console-web/dist:/srv/umbrella-console:ro" \
  mirror.gcr.io/library/caddy:2.10.2-alpine >/dev/null
wait_for() {
  for _ in $(seq 1 40); do curl -fsS "$1" >/dev/null 2>&1 && return 0; sleep 1; done
  echo "not ready: $1" >&2
  return 1
}
wait_for http://127.0.0.1:4100/ready
wait_for "$ID/health/ready"
wait_for "$GW/health/ready"
wait_for http://127.0.0.1:4400/health/ready
wait_for http://127.0.0.1:4500/health/ready
wait_for "$SHELL_ORIGIN/"
wait_for "$CONSOLE_ORIGIN/"

# Throwaway operators (one per spec: TOTP steps are single-use per operator); passwords via stdin.
operator() {
  local out
  out="$(printf '%s' "$E2E_ADMIN_PASSWORD" | ADMIN_EMAIL="$1" ADMIN_ROLE=super_admin \
    pnpm --silent --filter @suntek/identity-api admin:create)"
  printf '%s\n' "$out" | grep '^otpauth://'
}
emit() {
  if [[ -n "${GITHUB_ENV:-}" ]]; then
    echo "::add-mask::$2"
    echo "$1=$2" >> "$GITHUB_ENV"
  else
    printf 'export %s=%q\n' "$1" "$2"
  fi
}
emit E2E_OPERATOR_TOTP_URI "$(operator "$E2E_ADMIN_EMAIL")"
emit E2E_EVENTS_TOTP_URI "$(operator "$E2E_EVENTS_ADMIN_EMAIL")"
emit E2E_SHELL_TOTP_URI "$(operator "$E2E_SHELL_ADMIN_EMAIL")"
emit E2E_CONSOLE_TOTP_URI "$(operator "$E2E_CONSOLE_ADMIN_EMAIL")"
emit E2E_ORG_TOTP_URI "$(operator "$E2E_ORG_ADMIN_EMAIL")"
