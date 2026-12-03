#!/bin/sh
# Generates the Valkey ACL file from environment variables at start-up, so no password is committed.
# Each plane gets its own user restricted to its key prefixes (CLAUDE.md §4 "separate Redis ACL namespaces").
set -eu
: "${VALKEY_UMBRELLA_PASSWORD:?}" "${VALKEY_HEALTHCHECK_PASSWORD:?}"
umask 077
cat > /tmp/users.acl <<ACL
user default off
user healthcheck on >${VALKEY_HEALTHCHECK_PASSWORD} ~__none__ -@all +ping
user umbrella on >${VALKEY_UMBRELLA_PASSWORD} ~ent:* ~revoked:* ~stream:umbrella-* ~rl:umbrella:* ~idem:umbrella:* ~jti:umbrella:* &* +@all -@admin -@dangerous
ACL
exec valkey-server --aclfile /tmp/users.acl --appendonly yes --save ""
