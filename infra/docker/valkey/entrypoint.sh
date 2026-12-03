#!/bin/sh
# Generates the Valkey ACL file from environment variables at start-up, so no password is committed.
# Each plane gets its own user restricted to its key prefixes (CLAUDE.md §4 "separate Redis ACL namespaces").
set -eu
: "${VALKEY_UMBRELLA_PASSWORD:?}" "${VALKEY_HEALTHCHECK_PASSWORD:?}" "${VALKEY_IDENTITY_PASSWORD:?}" "${VALKEY_GATEWAY_PASSWORD:?}"
umask 077
cat > /tmp/users.acl <<ACL
user default off
user healthcheck on >${VALKEY_HEALTHCHECK_PASSWORD} ~__none__ -@all +ping
user umbrella on >${VALKEY_UMBRELLA_PASSWORD} ~ent:* ~revoked:* ~stream:umbrella-* ~rl:umbrella:* ~idem:umbrella:* ~jti:umbrella:* &* +@all -@admin -@dangerous
user identity on >${VALKEY_IDENTITY_PASSWORD} ~revoked:* ~rl:identity:* ~jti:identity:* +@all -@admin -@dangerous -@pubsub
user gateway on >${VALKEY_GATEWAY_PASSWORD} %R~revoked:* ~rl:gateway:* +@all -@admin -@dangerous -@pubsub
ACL
exec valkey-server --aclfile /tmp/users.acl --appendonly yes --save ""
