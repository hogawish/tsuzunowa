#!/bin/sh
# Restore one fixed generation without contacting the live database.
set -eu
umask 077
HERE=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
. "$HERE/common.sh"
GEN=${1:?usage: restore-test.sh /absolute/path/to/generations/GENERATION}
GEN=$(CDPATH='' cd -- "$GEN" && pwd)
ROOT=$(dirname "$(dirname "$GEN")")
mkdir "$ROOT/.lock" || die 'backup/restore lock exists'
NAME=''
VOL=''
cleanup() {
  [ -z "$NAME" ] || docker rm -f "$NAME" >/dev/null 2>&1 || true
  [ -z "$VOL" ] || docker volume rm "$VOL" >/dev/null 2>&1 || true
  rmdir "$ROOT/.lock"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
docker run --rm --network none \
  --mount "type=bind,src=$GEN,dst=/generation,readonly" \
  --mount "type=bind,src=$HERE,dst=/scripts,readonly" \
  "$HELPER" python /scripts/files.py verify /generation
ROLE=$(cat "$GEN/role")
DB=$(cat "$GEN/database")
IMAGE=${RESTORE_IMAGE:-$(cat "$GEN/image")}
VOL=$(docker volume create)
NAME=$(docker create --network none \
  -e "POSTGRES_USER=$ROLE" -e "POSTGRES_DB=$DB" \
  -e POSTGRES_HOST_AUTH_METHOD=trust \
  --mount "type=volume,src=$VOL,dst=/var/lib/postgresql/data" \
  --mount "type=bind,src=$GEN,dst=/generation,readonly" "$IMAGE")
docker start "$NAME" >/dev/null
i=0
# The official entrypoint briefly starts a temporary server during initdb.
# Wait for the final PID-1 server, not that temporary pg_isready success.
until docker exec "$NAME" sh -ec 'test "$(head -n 1 "$PGDATA/postmaster.pid")" = 1; pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"' >/dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -lt 90 ] || die 'throwaway Postgres did not become ready'
  sleep 1
done
docker exec "$NAME" pg_restore --exit-on-error --no-owner --no-acl \
  -U "$ROLE" -d "$DB" /generation/database.pgc
docker cp "$HERE/counts.sql" "$NAME:/tmp/counts.sql"
docker exec "$NAME" sh -ec 'psql -XAtq -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f /tmp/counts.sql > /tmp/counts; test -s /tmp/counts; cmp /tmp/counts /generation/counts'
echo "Verified database tables/counts and attachment SHA256: $(basename "$GEN")"
