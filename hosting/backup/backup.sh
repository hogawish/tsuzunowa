#!/bin/sh
# Local Docker daemon only; see README.md for the quiescence contract.
set -eu
umask 077
HERE=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
. "$HERE/common.sh"
[ "${BACKUP_MODE:-}" = quiesced ] || die 'set BACKUP_MODE=quiesced after stopping all application/external writers'
DEST=${BACKUP_DIR:-/var/backups/tsuzunowa}
KEEP=${BACKUP_KEEP:-7}
case "$KEEP" in ''|*[!0-9]*|0|0*) die 'BACKUP_KEEP must be a positive integer' ;; esac
PG=${BACKUP_POSTGRES:-tsuzunowa-postgres-1}
PROJECT=${BACKUP_PROJECT:-tsuzunowa}
WRITERS=${BACKUP_WRITERS:-tsuzunowa-server-1}
VOLUMES=${BACKUP_VOLUMES-tsuzunowa_uploads}
mkdir -p "$DEST"
DEST=$(CDPATH='' cd -- "$DEST" && pwd)
chmod 700 "$DEST"
mkdir "$DEST/.lock" || die 'backup/restore lock exists; inspect before removing a stale lock'
STAGE=''
cleanup() {
  [ -z "$STAGE" ] || rm -rf -- "$STAGE"
  rmdir "$DEST/.lock"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
mkdir -p "$DEST/generations"
check_source() {
  [ "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$PG")" = "$PROJECT" ] || die 'Postgres project mismatch'
  [ "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' "$PG")" = postgres ] || die 'Postgres service mismatch'
  [ "$(docker inspect -f '{{.State.Running}}' "$PG")" = true ] || die 'Postgres is not running'
  for writer in $WRITERS; do
    [ "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$writer")" = "$PROJECT" ] || die 'writer project mismatch'
    [ "$(docker inspect -f '{{.State.Running}}' "$writer")" = false ] || die "writer $writer must already be stopped"
  done
  for volume in $VOLUMES; do
    case "$volume" in ''|*[!a-zA-Z0-9_.-]*) die 'invalid volume name' ;; esac
    [ "$(docker volume inspect -f '{{index .Labels "com.docker.compose.project"}}' "$volume")" = "$PROJECT" ] || die "volume $volume project mismatch"
    [ -z "$(docker ps -q --filter "volume=$volume")" ] || die "volume $volume has a running consumer"
    found=false
    for writer in $WRITERS; do
      mounts=$(docker inspect -f '{{range .Mounts}}{{println .Name}}{{end}}' "$writer")
      for mount in $mounts; do [ "$mount" != "$volume" ] || found=true; done
    done
    [ "$found" = true ] || die "volume $volume is not mounted by an identified writer"
  done
}
check_source
STAGE=$(mktemp -d "$DEST/.pending.XXXXXXXX")
GEN="$(date -u +%Y%m%dT%H%M%SZ)-${STAGE##*.pending.}"
printf '%s\n' "$GEN" > "$STAGE/generation"
docker inspect -f '{{.Id}}' "$PG" > "$STAGE/postgres-id"
docker inspect -f '{{.Image}}' "$PG" > "$STAGE/image"
docker inspect -f '{{.Config.Image}}' "$PG" > "$STAGE/image-reference"
docker exec "$PG" printenv POSTGRES_USER > "$STAGE/role"
docker exec "$PG" printenv POSTGRES_DB > "$STAGE/database"
docker exec "$PG" sh -ec 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > "$STAGE/database.pgc"
docker exec -i "$PG" sh -ec 'psql -XAtq -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < "$HERE/counts.sql" > "$STAGE/counts"
[ -s "$STAGE/counts" ] || die 'database has no application tables'
docker exec -i "$PG" sh -ec 'psql -XAtq -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < "$HERE/external.sql" > "$STAGE/external-files.tsv"
printf '%s\n' $VOLUMES > "$STAGE/volumes.list"
PREVIOUS=''
if [ -f "$DEST/LAST_SUCCESS" ]; then
  read -r PREVIOUS < "$DEST/LAST_SUCCESS"
  case "$PREVIOUS" in *[!a-zA-Z0-9_-]*|'') die 'invalid LAST_SUCCESS' ;; esac
fi
mkdir -p "$STAGE/volumes"
for volume in $VOLUMES; do
  mkdir "$STAGE/volumes/$volume"
  docker run --rm --network none --user "$(id -u):$(id -g)" \
    --mount "type=volume,src=$volume,dst=/src,readonly" \
    --mount "type=bind,src=$DEST,dst=/backup" \
    --mount "type=bind,src=$HERE,dst=/scripts,readonly" \
    "$HELPER" python /scripts/files.py snapshot /src "/backup/${STAGE##*/}/volumes/$volume" "/backup/generations/$PREVIOUS/volumes/$volume"
done
check_source
[ "$(docker inspect -f '{{.Id}}' "$PG")" = "$(cat "$STAGE/postgres-id")" ] || die 'source Postgres was replaced during backup'
docker run --rm --network none --user "$(id -u):$(id -g)" \
  --mount "type=bind,src=$STAGE,dst=/generation" \
  --mount "type=bind,src=$HERE,dst=/scripts,readonly" \
  "$HELPER" python /scripts/files.py seal /generation
# Only a complete pair becomes visible. Never modify an old generation.
mv "$STAGE" "$DEST/generations/$GEN"
STAGE=''
printf '%s\n' "$GEN" > "$DEST/.last-success.part"
mv "$DEST/.last-success.part" "$DEST/LAST_SUCCESS"
docker run --rm --network none --user "$(id -u):$(id -g)" \
  --mount "type=bind,src=$DEST,dst=/backup" \
  --mount "type=bind,src=$HERE,dst=/scripts,readonly" \
  "$HELPER" python /scripts/files.py retain /backup "$KEEP"
echo "Completed $GEN"
EXTERNAL=$(wc -l < "$DEST/generations/$GEN/external-files.tsv")
[ "$EXTERNAL" -eq 0 ] || echo "NOT INCLUDED: $((EXTERNAL)) attachments are in external storages. They need a backup of their own; see external-files.tsv"
