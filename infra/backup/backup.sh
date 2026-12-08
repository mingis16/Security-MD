#!/usr/bin/env bash
# Nightly database backup (DECISIONS D-111; RUNBOOK §4 "Backups").
#
#   infra/backup/backup.sh            # on the production server, from the repository folder
#
# 1. pg_dump of the whole database in custom format (compressed, restorable table by table), made
#    inside the postgres container as the superuser so Timescale and RLS objects come out exactly.
# 2. A SHA-256 next to it, then a copy off the server with rclone when BACKUP_REMOTE is set.
# 3. Local copies older than BACKUP_KEEP_DAYS (default 14) are deleted.
# Files (photos, logos, PDFs) are in the S3 bucket: turn on the provider's versioning / replication
# for those (RUNBOOK) — this script covers the database.
#
# Cron (daily 02:00 server time):  0 2 * * * cd /srv/guardops && infra/backup/backup.sh >> backups/backup.log 2>&1
set -euo pipefail
cd "$(dirname "$0")/../.."
ENV_FILE=${ENV_FILE:-.env.production}
[ -f "$ENV_FILE" ] && set -a && . "./$ENV_FILE" && set +a
COMPOSE="docker compose -f infra/docker/docker-compose.prod.yml --env-file $ENV_FILE"
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
NAME="guardops-$STAMP.dump"
mkdir -p backups

echo "[$(date -u +%FT%TZ)] backup $NAME"
# Timescale: pre/post restore hooks are used on restore; the dump itself is a normal pg_dump.
$COMPOSE exec -T postgres pg_dump -U postgres -d guardops -Fc -Z 6 -f "/backups/$NAME"
( cd backups && sha256sum "$NAME" > "$NAME.sha256" )
SIZE=$(du -h "backups/$NAME" | cut -f1)
echo "[$(date -u +%FT%TZ)] wrote backups/$NAME ($SIZE)"

if [ -n "${BACKUP_REMOTE:-}" ]; then
  rclone copy "backups/$NAME" "$BACKUP_REMOTE/" && rclone copy "backups/$NAME.sha256" "$BACKUP_REMOTE/"
  echo "[$(date -u +%FT%TZ)] copied to $BACKUP_REMOTE"
else
  echo "WARNING: BACKUP_REMOTE is empty — the backup exists only on this server."
fi

find backups -name 'guardops-*.dump*' -mtime +"${BACKUP_KEEP_DAYS:-14}" -delete
echo "[$(date -u +%FT%TZ)] done"
