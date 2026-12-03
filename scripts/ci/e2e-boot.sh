#!/usr/bin/env bash
# Boots umbrella-api, identity-api and gateway-bff containers against the compose stack and creates
# a throwaway E2E operator. Expects the variables from scripts/ci/stack-env.sh in the environment.
# Usage: scripts/ci/e2e-boot.sh [image-tag]   (writes E2E_OPERATOR_TOTP_URI to $GITHUB_ENV or stdout)
set -euo pipefail
TAG="${1:-e2e}"
GW=http://127.0.0.1:4300
ID=http://127.0.0.1:4200
for svc in umbrella-api identity-api gateway-bff; do
  docker rm -f "$svc" >/dev/null 2>&1 || true
done
docker run -d --name umbrella-api --network host \
  -e APP_ENV=test -e PORT=4100 -e LOG_LEVEL=info \
  -e UMBRELLA_DB_URL -e UMBRELLA_TENANT_DB_URL \
  -e IDENTITY_ISSUER="$ID" -e IDENTITY_JWKS_JSON \
  -e SERVICE_ASSERTION_MODE=required -e GATEWAY_ISSUER="$GW" -e GATEWAY_JWKS_JSON \
  -e UMBRELLA_REDIS_URL="$REDIS_URL" \
  -e SUNTEK_DATA_KEYS -e SUNTEK_ACTIVE_DATA_KEY -e SUNTEK_LOOKUP_KEY \
  "suntek/umbrella-api:$TAG" >/dev/null
docker run -d --name identity-api --network host \
  -e APP_ENV=test -e PORT=4200 -e LOG_LEVEL=info \
  -e IDENTITY_DB_URL -e IDENTITY_REDIS_URL -e IDENTITY_ISSUER="$ID" \
  -e IDENTITY_SIGNING_KEY_PEM -e IDENTITY_SIGNING_KID \
  -e SUNTEK_DATA_KEYS -e SUNTEK_ACTIVE_DATA_KEY -e SUNTEK_LOOKUP_KEY \
  -e ALLOWED_ORIGINS="$GW" -e COOKIE_SECURE=false \
  "suntek/identity-api:$TAG" >/dev/null
docker run -d --name gateway-bff --network host \
  -e APP_ENV=test -e PORT=4300 -e LOG_LEVEL=info \
  -e GATEWAY_REDIS_URL -e IDENTITY_ISSUER="$ID" -e IDENTITY_JWKS_URL="$ID/.well-known/jwks.json" \
  -e IDENTITY_UPSTREAM_URL="$ID" -e UMBRELLA_UPSTREAM_URL=http://127.0.0.1:4100 \
  -e GATEWAY_ISSUER="$GW" -e GATEWAY_ASSERTION_KEY_PEM -e GATEWAY_ASSERTION_KID \
  -e ALLOWED_ORIGINS="$GW" \
  "suntek/gateway-bff:$TAG" >/dev/null
wait_for() {
  for _ in $(seq 1 40); do curl -fsS "$1" >/dev/null 2>&1 && return 0; sleep 1; done
  echo "not ready: $1" >&2
  return 1
}
wait_for http://127.0.0.1:4100/ready
wait_for "$ID/health/ready"
wait_for "$GW/health/ready"

# Throwaway operator for the auth-flow spec; the password comes from stdin, never argv.
out="$(printf '%s' "$E2E_ADMIN_PASSWORD" | ADMIN_EMAIL="$E2E_ADMIN_EMAIL" ADMIN_ROLE=super_admin \
  pnpm --silent --filter @suntek/identity-api admin:create)"
uri="$(printf '%s\n' "$out" | grep '^otpauth://')"
if [[ -n "${GITHUB_ENV:-}" ]]; then
  echo "::add-mask::$uri"
  echo "E2E_OPERATOR_TOTP_URI=$uri" >> "$GITHUB_ENV"
else
  printf 'export E2E_OPERATOR_TOTP_URI=%q\n' "$uri"
fi
