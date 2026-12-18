#!/bin/sh
# Prove that a database dump can be restored.
#
#   ./restore-test.sh /var/backups/tsuzunowa/db/db-YYYYMMDD-HHMM.pgc
#
# A throwaway Postgres is started beside the live one, the dump is restored
# into it, and every table's row count is compared with the live database.
# Nothing is written to the live stack; it is only asked to count rows. The
# throwaway container and its volume are removed when this exits, however it
# exits.
#
# The throwaway publishes no port and uses trust authentication, so no password
# exists anywhere in this script. It runs the same image as the live container,
# so the restore is not attempted by an older pg_restore than wrote the dump.
#
# A backup nobody has restored is not a backup, it is a belief. Run this after
# changing anything about how backups are taken, and on a schedule besides.
#
# Settings, all optional:
#   BACKUP_POSTGRES   the live database container (default tsuzunowa-postgres-1)
#   RESTORE_IMAGE     image for the throwaway (default: the live container's own)
set -eu

DUMP=${1:?usage: restore-test.sh <path to a .pgc dump>}
[ -f "$DUMP" ] || { echo "no such dump: $DUMP" >&2; exit 1; }

PG=${BACKUP_POSTGRES:-tsuzunowa-postgres-1}
NAME=restore-test-$$
VOL=restore-test-$$
FILE=$(basename "$DUMP")

# Match the live stack rather than assume anything about it. None of these are
# secret: the password is not read, and the throwaway does not use one.
ROLE=$(docker exec "$PG" printenv POSTGRES_USER)
DB=$(docker exec "$PG" printenv POSTGRES_DB)
IMAGE=${RESTORE_IMAGE:-$(docker inspect --format '{{.Config.Image}}' "$PG")}

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker volume rm "$VOL" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "=== starting a throwaway Postgres ($IMAGE) ==="
docker run -d --name "$NAME" \
  -e POSTGRES_USER="$ROLE" -e POSTGRES_DB="$DB" \
  -e POSTGRES_HOST_AUTH_METHOD=trust \
  -v "$VOL":/var/lib/postgresql/data \
  -v "$(cd "$(dirname "$DUMP")" && pwd)":/dumps:ro \
  "$IMAGE" >/dev/null

printf 'waiting for it'
i=0
while ! docker exec "$NAME" pg_isready -U "$ROLE" -d "$DB" >/dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -gt 90 ] && { echo; echo "it never came up"; exit 1; }
  printf '.'
  sleep 1
done
echo ' up'

echo
echo "=== restoring $FILE ==="
start=$(date +%s)
docker exec "$NAME" pg_restore -U "$ROLE" -d "$DB" --no-owner --no-acl \
  "/dumps/$FILE" 2>&1 | tail -25 || echo '(pg_restore reported problems: see above)'
echo "restore took $(( $(date +%s) - start ))s"

echo
echo '=== row counts, restored against live ==='
TABLES=$(docker exec "$NAME" psql -U "$ROLE" -d "$DB" -At \
  -c "select tablename from pg_tables where schemaname = 'public' order by 1")

if [ -z "$TABLES" ]; then
  echo 'the restored database has no tables: the dump did not replay'
  exit 1
fi

differences=0
tables=0
printf '%-34s %12s %12s\n' 'table' 'restored' 'live'
for t in $TABLES; do
  restored=$(docker exec "$NAME" psql -U "$ROLE" -d "$DB" -At \
               -c "select count(*) from \"$t\"" 2>/dev/null || echo ERR)
  live=$(docker exec "$PG" sh -c \
           "psql -U \$POSTGRES_USER -d \$POSTGRES_DB -At -c 'select count(*) from \"$t\"'" \
           2>/dev/null || echo ERR)
  tables=$((tables + 1))
  if [ "$restored" = "$live" ]; then
    printf '%-34s %12s %12s\n' "$t" "$restored" "$live"
  else
    printf '%-34s %12s %12s   <-- differs\n' "$t" "$restored" "$live"
    differences=$((differences + 1))
  fi
done

echo
echo "tables: $tables / differing: $differences"
echo 'Tables that record activity grow between the dump and this comparison, so'
echo 'a small excess on the live side is expected. A shortfall is not.'
