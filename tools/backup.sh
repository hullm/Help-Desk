#!/usr/bin/env bash
# Back up the help desk: the database and the uploaded avatars.
#
#   tools/backup.sh                 # write to ./backups
#   tools/backup.sh /mnt/nas/hd     # write somewhere else
#
# Run it from cron. See SETUP.md for the crontab line.
#
# BOTH pieces are needed. The database holds the path to each avatar in users.avatar_path;
# the files themselves live on disk. Restoring one without the other leaves every profile
# photo a broken image, and that is not recoverable — the images are not reproducible from
# anything else.
#
# The dump is taken with pg_dump's custom format (-Fc): compressed, and restorable
# selectively with pg_restore. Plain SQL would also work but is larger and slower to load.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$HERE"

DEST="${1:-$HERE/backups}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-30}"
STAMP="$(date +%Y-%m-%d_%H%M%S)"

if [[ ! -f .env ]]; then
  echo "error: $HERE/.env not found" >&2
  exit 1
fi

set -a
# shellcheck source=/dev/null
source .env
set +a

: "${POSTGRES_DB:?not set in .env}"
: "${POSTGRES_USER:?not set in .env}"

if ! docker inspect -f '{{.State.Running}}' helpdesk-db 2>/dev/null | grep -q true; then
  echo "error: helpdesk-db is not running — nothing to back up" >&2
  exit 1
fi

mkdir -p "$DEST"

DB_FILE="$DEST/helpdesk-db-$STAMP.dump"
UP_FILE="$DEST/helpdesk-uploads-$STAMP.tar.gz"

echo "-- database --"
# Write to a .partial first and rename on success. A backup job killed halfway through
# otherwise leaves a truncated file with a plausible name, which is worse than no file:
# you find out it is short only when you try to restore from it.
docker exec -e PGPASSWORD="$DB_PASSWORD" helpdesk-db \
  pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc > "$DB_FILE.partial"
mv "$DB_FILE.partial" "$DB_FILE"
echo "   $DB_FILE ($(du -h "$DB_FILE" | cut -f1))"

echo "-- uploads --"
if [[ -d data/uploads ]]; then
  tar czf "$UP_FILE.partial" -C data uploads
  mv "$UP_FILE.partial" "$UP_FILE"
  echo "   $UP_FILE ($(du -h "$UP_FILE" | cut -f1))"
else
  echo "   no data/uploads directory yet — skipped"
fi

# Verify the dump is readable rather than trusting that pg_dump exited 0. This catches a
# truncated or corrupt archive now, while you still have the running database to retry
# from, instead of during an emergency restore.
echo "-- verify --"
if docker exec -i helpdesk-db pg_restore --list < "$DB_FILE" > /dev/null 2>&1; then
  echo "   dump is readable, $(docker exec -i helpdesk-db pg_restore --list < "$DB_FILE" | grep -c '^[0-9]') objects"
else
  echo "   ERROR: the dump could not be read back. Do not trust it." >&2
  exit 1
fi

echo "-- prune (older than ${KEEP_DAYS} days) --"
find "$DEST" -maxdepth 1 -name 'helpdesk-*' -type f -mtime "+$KEEP_DAYS" -print -delete || true

echo
echo "done. Backups in $DEST:"
ls -1t "$DEST" | head -6

# A backup you have never restored is a hypothesis, not a backup. Practise it once, on a
# throwaway copy, before you need it:
#
#   docker exec -i helpdesk-db pg_restore -U ${POSTGRES_USER} -d ${POSTGRES_DB} \
#     --clean --if-exists < <dump>
#   tar xzf <uploads.tar.gz> -C data
