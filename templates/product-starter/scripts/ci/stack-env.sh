#!/usr/bin/env bash
# Throwaway credentials for the ephemeral CI/E2E stack (never used outside a single job).
# Writes them to $GITHUB_ENV (CI) or prints export lines (local: `eval "$(scripts/ci/stack-env.sh)"`).
set -euo pipefail
gen() { head -c 18 /dev/urandom | base64 | tr -d '/+=' ; }
ADMIN="$(gen)"; OWNER="$(gen)"; APP="$(gen)"; WORKER="$(gen)"
VK__SHORT__="$(gen)"; VKHEALTH="$(gen)"; VKEVENTS="$(gen)"
DB=__short___ci
pem() { openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 2>/dev/null | awk 'BEGIN{ORS="\\n"}{print}'; }
jwks() { PEM="$1" KID="$2" node -e 'const k=require("crypto").createPublicKey(process.env.PEM.replace(/\\n/g,"\n")).export({format:"jwk"});process.stdout.write(JSON.stringify({keys:[{...k,kid:process.env.KID,alg:"ES256",use:"sig"}]}))'; }
# E2E stand-ins: the gateway's assertion key, this product's peer key and Umbrella's lease key.
GWPEM="$(pem)"; PEERPEM="$(pem)"; LEASEPEM="$(pem)"
lines=(
  "PG_ADMIN_PASSWORD=$ADMIN"
  "PG_ADMIN_URL=postgres://postgres:$ADMIN@127.0.0.1:__PG_PORT__/postgres"
  "__SHORT___DB_NAME=$DB"
  "__SHORT___OWNER_PASSWORD=$OWNER"
  "__SHORT___APP_PASSWORD=$APP"
  "__SHORT___WORKER_PASSWORD=$WORKER"
  "__SHORT___MIGRATE_DB_URL=postgres://__short___owner:$OWNER@127.0.0.1:__PG_PORT__/$DB"
  "__SHORT___API_DB_URL=postgres://__short___app:$APP@127.0.0.1:__PG_PORT__/$DB"
  "__SHORT___WORKER_DB_URL=postgres://__short___worker:$WORKER@127.0.0.1:__PG_PORT__/$DB"
  "VALKEY___SHORT___PASSWORD=$VK__SHORT__"
  "VALKEY_HEALTHCHECK_PASSWORD=$VKHEALTH"
  "VALKEY_EVENTS_PASSWORD=$VKEVENTS"
  "__SHORT___REDIS_URL=redis://__short__:$VK__SHORT__@127.0.0.1:__VALKEY_PORT__/0"
  "__SHORT___EVENTS_REDIS_URL=redis://events:$VKEVENTS@127.0.0.1:__VALKEY_PORT__/0"
  "E2E_GATEWAY_ISSUER=http://gateway.e2e.test"
  "E2E_GATEWAY_KEY_PEM=$GWPEM"
  "GATEWAY_JWKS_JSON=$(jwks "$GWPEM" e2e-gw)"
  "__SHORT___PEER_KID=e2e-peer"
  "__SHORT___PEER_KEY_PEM=$PEERPEM"
  "E2E_PEER_JWKS_JSON=$(jwks "$PEERPEM" e2e-peer)"
  "E2E_LEASE_KEY_PEM=$LEASEPEM"
  "UMBRELLA_LEASE_JWKS_JSON=$(jwks "$LEASEPEM" e2e-lease)"
)
for secret in "$ADMIN" "$OWNER" "$APP" "$WORKER" "$VK__SHORT__" "$VKHEALTH" "$VKEVENTS" "$GWPEM" "$PEERPEM" "$LEASEPEM"; do
  [[ -n "${GITHUB_ACTIONS:-}" ]] && echo "::add-mask::$secret"
done
if [[ -n "${GITHUB_ENV:-}" ]]; then
  printf '%s\n' "${lines[@]}" >> "$GITHUB_ENV"
else
  for l in "${lines[@]}"; do printf 'export %s=%q\n' "${l%%=*}" "${l#*=}"; done
fi
