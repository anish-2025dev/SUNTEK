#!/usr/bin/env bash
# Throwaway credentials for the ephemeral CI/E2E stack (never used outside a single job).
# Writes them to $GITHUB_ENV (CI) or prints export lines (local).
set -euo pipefail
gen() { head -c 18 /dev/urandom | base64 | tr -d '/+=' ; }
ADMIN="$(gen)"; OWNER="$(gen)"; CONTROL="$(gen)"; TENANT="$(gen)"; AUTH="$(gen)"; WORKER="$(gen)"
VALKEY="$(gen)"; HEALTH="$(gen)"; VKID="$(gen)"; VKGW="$(gen)"; S3KEY="ci$(gen)"; S3SECRET="$(gen)"
DB=umbrella_ci
DATAKEY="$(head -c 32 /dev/urandom | base64 -w0)"; LOOKUPKEY="$(head -c 32 /dev/urandom | base64 -w0)"
# ES256 signing key for the ephemeral identity-api (PKCS#8, newlines escaped as \n on one line).
SIGNPEM="$(openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 2>/dev/null | awk 'BEGIN{ORS="\\n"}{print}')"
GWPEM="$(openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 2>/dev/null | awk 'BEGIN{ORS="\\n"}{print}')"
# Public JWKS (no private material) for the services that verify these keys.
jwks() { PEM="$1" KID="$2" node -e 'const k=require("crypto").createPublicKey(process.env.PEM.replace(/\\n/g,"\n")).export({format:"jwk"});process.stdout.write(JSON.stringify({keys:[{...k,kid:process.env.KID,alg:"ES256",use:"sig"}]}))'; }
IDJWKS="$(jwks "$SIGNPEM" ci-es256)"; GWJWKS="$(jwks "$GWPEM" ci-gw-es256)"
E2EPW="e2e-$(gen)-$(gen)"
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
  "VALKEY_IDENTITY_PASSWORD=$VKID"
  "VALKEY_GATEWAY_PASSWORD=$VKGW"
  "IDENTITY_REDIS_URL=redis://identity:$VKID@127.0.0.1:6379/0"
  "GATEWAY_REDIS_URL=redis://gateway:$VKGW@127.0.0.1:6379/0"
  "IDENTITY_DB_URL=postgres://umbrella_auth_svc:$AUTH@127.0.0.1:5432/$DB"
  "SUNTEK_DATA_KEYS=kci:$DATAKEY"
  "SUNTEK_ACTIVE_DATA_KEY=kci"
  "SUNTEK_LOOKUP_KEY=$LOOKUPKEY"
  "IDENTITY_SIGNING_KID=ci-es256"
  "IDENTITY_SIGNING_KEY_PEM=$SIGNPEM"
  "IDENTITY_JWKS_JSON=$IDJWKS"
  "GATEWAY_ASSERTION_KID=ci-gw-es256"
  "GATEWAY_ASSERTION_KEY_PEM=$GWPEM"
  "GATEWAY_JWKS_JSON=$GWJWKS"
  "E2E_ADMIN_EMAIL=e2e-operator@example.test"
  "E2E_ADMIN_PASSWORD=$E2EPW"
  "S3_ENDPOINT=http://127.0.0.1:8333"
  "S3_ACCESS_KEY=$S3KEY"
  "S3_SECRET_KEY=$S3SECRET"
)
for secret in "$ADMIN" "$OWNER" "$CONTROL" "$TENANT" "$AUTH" "$WORKER" "$VALKEY" "$HEALTH" "$VKID" "$VKGW" "$S3SECRET" "$DATAKEY" "$LOOKUPKEY" "$SIGNPEM" "$GWPEM" "$E2EPW"; do
  [[ -n "${GITHUB_ACTIONS:-}" ]] && echo "::add-mask::$secret"
done
if [[ -n "${GITHUB_ENV:-}" ]]; then
  printf '%s\n' "${lines[@]}" >> "$GITHUB_ENV"
else
  for l in "${lines[@]}"; do printf 'export %s=%q\n' "${l%%=*}" "${l#*=}"; done
fi
