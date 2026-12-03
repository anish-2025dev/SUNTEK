#!/usr/bin/env bash
# Throwaway credentials for the ephemeral CI/E2E stack (never used outside a single job).
# Writes them to $GITHUB_ENV (CI) or prints export lines (local).
set -euo pipefail
gen() { head -c 18 /dev/urandom | base64 | tr -d '/+=' ; }
ADMIN="$(gen)"; OWNER="$(gen)"; CONTROL="$(gen)"; TENANT="$(gen)"; AUTH="$(gen)"; WORKER="$(gen)"
VALKEY="$(gen)"; HEALTH="$(gen)"; S3KEY="ci$(gen)"; S3SECRET="$(gen)"
DB=umbrella_ci
lines=(
  "PG_ADMIN_PASSWORD=$ADMIN"
  "PG_ADMIN_URL=postgres://postgres:$ADMIN@127.0.0.1:5432/postgres"
  "UMBRELLA_DB_NAME=$DB"
  "UMBRELLA_OWNER_PASSWORD=$OWNER"
  "UMBRELLA_CONTROL_PASSWORD=$CONTROL"
  "UMBRELLA_TENANT_PASSWORD=$TENANT"
  "UMBRELLA_AUTH_PASSWORD=$AUTH"
  "UMBRELLA_WORKER_PASSWORD=$WORKER"
  "UMBRELLA_MIGRATE_DB_URL=postgres://umbrella_owner:$OWNER@127.0.0.1:5432/$DB"
  "UMBRELLA_DB_URL=postgres://umbrella_control_svc:$CONTROL@127.0.0.1:5432/$DB"
  "UMBRELLA_TENANT_DB_URL=postgres://umbrella_tenant_svc:$TENANT@127.0.0.1:5432/$DB"
  "VALKEY_UMBRELLA_PASSWORD=$VALKEY"
  "VALKEY_HEALTHCHECK_PASSWORD=$HEALTH"
  "REDIS_URL=redis://umbrella:$VALKEY@127.0.0.1:6379/0"
  "S3_ENDPOINT=http://127.0.0.1:8333"
  "S3_ACCESS_KEY=$S3KEY"
  "S3_SECRET_KEY=$S3SECRET"
)
for secret in "$ADMIN" "$OWNER" "$CONTROL" "$TENANT" "$AUTH" "$WORKER" "$VALKEY" "$HEALTH" "$S3SECRET"; do
  [[ -n "${GITHUB_ACTIONS:-}" ]] && echo "::add-mask::$secret"
done
if [[ -n "${GITHUB_ENV:-}" ]]; then
  printf '%s\n' "${lines[@]}" >> "$GITHUB_ENV"
else
  printf 'export %s\n' "${lines[@]}"
fi
