#!/bin/sh
# Generates the Valkey ACL file from environment variables at start-up, so no password is committed.
# The `__short__` user is restricted to the __SHORT__ key prefixes plus a selector that may only read and consume
# (never add, trim or delete) the Umbrella event stream (CLAUDE.md §4 "separate Redis ACL namespaces"). `events` exists only in development and CI to
# publish test events; deployments use Umbrella's own Valkey and its ACL (SUNTEK infra).
set -eu
: "${VALKEY___SHORT___PASSWORD:?}" "${VALKEY_HEALTHCHECK_PASSWORD:?}" "${VALKEY_EVENTS_PASSWORD:?}"
umask 077
cat > /tmp/users.acl <<ACL
user default off
user healthcheck on >${VALKEY_HEALTHCHECK_PASSWORD} ~__none__ -@all +ping
user __short__ on >${VALKEY___SHORT___PASSWORD} ~jti:__PRODUCT_KEY__:* ~ent:__PRODUCT_KEY__:* ~access:__PRODUCT_KEY__:* -@all +ping +client|setname +get +set +del +pexpire +pttl +exists (~stream:umbrella-events -@all +xread +xreadgroup +xack +xautoclaim +xgroup|create +xrevrange +xinfo|groups +xpending)
user events on >${VALKEY_EVENTS_PASSWORD} ~stream:umbrella-events -@all +@stream +@connection +ping
ACL
exec valkey-server --aclfile /tmp/users.acl --appendonly yes --save ""
