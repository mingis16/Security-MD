#!/usr/bin/env bash
# Restore a backup into a database (DECISIONS D-111; RUNBOOK §4 "Restore").
#
#   infra/backup/restore.sh backups/guardops-20261208T020000Z.dump            # into a NEW database
#   infra/backup/restore.sh backups/guardops-….dump guardops                  # replace production (!)
#
# Default target is a fresh database `guardops_restore` next to production, so a drill never touches
# live data. Checks the SHA-256 first. Uses Timescale's pre/post restore hooks. Prints row counts of the
# main tables at the end so they can be compared with production.
set -euo pipefail
cd "$(dirname "$0")/../.."
FILE=${1:?usage: restore.sh <backup.dump> [target_db]}
TARGET=${2:-guardops_restore}
ENV_FILE=${ENV_FILE:-.env.production}
COMPOSE="docker compose -f infra/docker/docker-compose.prod.yml --env-file $ENV_FILE"
[ -f "$FILE.sha256" ] && ( cd "$(dirname "$FILE")" && sha256sum -c "$(basename "$FILE").sha256" )
NAME=$(basename "$FILE")

if [ "$TARGET" = "guardops" ]; then
  read -r -p "This REPLACES the live database. Stop api/worker first. Type REPLACE to continue: " ok
  [ "$ok" = "REPLACE" ] || exit 1
fi

psql_() { $COMPOSE exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres "$@"; }
psql_ -d postgres -c "DROP DATABASE IF EXISTS $TARGET WITH (FORCE);"
psql_ -d postgres -c "CREATE DATABASE $TARGET OWNER guardops_migrator;"
psql_ -d "$TARGET" -c "CREATE EXTENSION IF NOT EXISTS timescaledb; SELECT timescaledb_pre_restore();"
$COMPOSE exec -T postgres pg_restore -U postgres -d "$TARGET" --no-owner --role=postgres "/backups/$NAME" || true
psql_ -d "$TARGET" -c "SELECT timescaledb_post_restore();"
psql_ -d "$TARGET" -c "ALTER DATABASE $TARGET OWNER TO guardops_migrator;"
psql_ -d "$TARGET" -c "GRANT CONNECT ON DATABASE $TARGET TO guardops_app, guardops_platform;"
echo "Row counts in $TARGET:"
psql_ -d "$TARGET" -c "SELECT 'tenants' t, count(*) FROM tenants UNION ALL SELECT 'users', count(*) FROM users
  UNION ALL SELECT 'attendance_events', count(*) FROM attendance_events UNION ALL SELECT 'patrol_logs', count(*) FROM patrol_logs
  UNION ALL SELECT 'payslips', count(*) FROM payslips UNION ALL SELECT 'invoices', count(*) FROM invoices;"
