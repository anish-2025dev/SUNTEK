#!/usr/bin/env bash
# Backup → age encryption → restore verification drill (V4 §13, CLAUDE.md CI gate 7).
# Uses the compose PostgreSQL 18 container so pg_dump/pg_restore match the server version.
# Usage: scripts/dr/backup-restore-drill.sh <database>
set -euo pipefail
DB="${1:?database name}"
COMPOSE="docker compose -f infra/docker/compose.dev.yml"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
RESTORED="${DB}_restore_drill"

age-keygen -o "$WORK/drill.key" 2>/dev/null
RECIPIENT="$(age-keygen -y "$WORK/drill.key")"

echo "dump + encrypt"
$COMPOSE exec -T postgres pg_dump -U postgres -Fc --no-owner "$DB" | age -r "$RECIPIENT" -o "$WORK/backup.dump.age"
test -s "$WORK/backup.dump.age"
if head -c 5 "$WORK/backup.dump.age" | grep -q PGDMP; then echo "backup is not encrypted" >&2; exit 1; fi

echo "decrypt + restore"
$COMPOSE exec -T postgres psql -U postgres -v ON_ERROR_STOP=1 -c "drop database if exists \"$RESTORED\"" -c "create database \"$RESTORED\""
age -d -i "$WORK/drill.key" "$WORK/backup.dump.age" | $COMPOSE exec -T postgres pg_restore -U postgres --no-owner -d "$RESTORED" --exit-on-error

echo "verify"
q='select string_agg(n.nspname || '"'"'.'"'"' || c.relname || '"'"':'"'"' || c.relrowsecurity || c.relforcerowsecurity, '"'"','"'"' order by n.nspname, c.relname)
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('"'"'r'"'"','"'"'p'"'"') and n.nspname in ('"'"'umbrella'"'"','"'"'identity'"'"','"'"'public'"'"')'
SRC="$($COMPOSE exec -T postgres psql -U postgres -d "$DB" -Atc "$q")"
DST="$($COMPOSE exec -T postgres psql -U postgres -d "$RESTORED" -Atc "$q")"
MIG_SRC="$($COMPOSE exec -T postgres psql -U postgres -d "$DB" -Atc 'select string_agg(version||checksum, $$,$$ order by version) from public.schema_migrations')"
MIG_DST="$($COMPOSE exec -T postgres psql -U postgres -d "$RESTORED" -Atc 'select string_agg(version||checksum, $$,$$ order by version) from public.schema_migrations')"
[[ -n "${DRILL_KEEP:-}" ]] || $COMPOSE exec -T postgres psql -U postgres -c "drop database \"$RESTORED\"" >/dev/null
if [[ "$SRC" != "$DST" || "$MIG_SRC" != "$MIG_DST" || -z "$MIG_SRC" ]]; then
  echo "restore verification FAILED" >&2
  exit 1
fi
echo "restore verification passed ($(echo "$MIG_SRC" | tr ',' '\n' | wc -l) migrations, tables and RLS flags identical)"
