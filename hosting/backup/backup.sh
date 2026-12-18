#!/bin/sh
# Back up a Docker stack that keeps its state in a Postgres database and one or
# more volumes. Defaults suit a Tsuzunowa deployment; nothing here is specific
# to one.
#
#   ./backup.sh
#
# Everything is read through Docker, so this needs no password of its own and
# no access to the stack's .env: the database role and name are read inside the
# Postgres container.
#
# Settings, all optional:
#   BACKUP_DIR           where backups are written (default /var/backups/tsuzunowa)
#   BACKUP_KEEP          how many database dumps to keep (default 7)
#   BACKUP_POSTGRES      the database container (default tsuzunowa-postgres-1)
#   BACKUP_VOLUMES       volumes to copy, space separated (default tsuzunowa_uploads)
#                        empty means the database only
#   BACKUP_HELPER_IMAGE  small image used to read volumes (default alpine)
set -eu

DEST=${BACKUP_DIR:-/var/backups/tsuzunowa}
KEEP=${BACKUP_KEEP:-7}
PG=${BACKUP_POSTGRES:-tsuzunowa-postgres-1}
VOLUMES=${BACKUP_VOLUMES-tsuzunowa_uploads}
HELPER=${BACKUP_HELPER_IMAGE:-alpine}

STAMP=$(date +%Y%m%d-%H%M)
LOG="$DEST/backup.log"
OWNER="$(id -u):$(id -g)"

mkdir -p "$DEST/db" "$DEST/volumes"

note() { echo "$(date -Is) $*" | tee -a "$LOG"; }
fail() { note "FAILED: $*"; exit 1; }

# Only one run at a time. mkdir fails if the directory is already there, which
# makes it a lock that needs no extra tooling.
if ! mkdir "$DEST/.lock" 2>/dev/null; then
  echo "another backup is running (remove $DEST/.lock if it is stale)" >&2
  exit 1
fi
trap 'rmdir "$DEST/.lock" 2>/dev/null || true' EXIT

note "start $STAMP"

# --- 1. The database, first ---
#
# The database is dumped before the volumes are copied, and the order matters.
# A dump taken afterwards can name files the copy does not contain, and a
# backup that refers to data it does not hold is not a backup. This way round
# the copy may hold a few files the dump has not heard of, and a file nobody
# refers to costs nothing.
#
# -Fc is a compressed archive: pg_restore can replay all of it or part of it.
# The role and database names are read inside the container, so no credential
# passes through this script.
#
# The dump is written under a .part name and renamed once complete, so a run
# that dies halfway cannot leave something that looks like a good backup.
note "dumping database from $PG"
docker exec "$PG" sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' \
  > "$DEST/db/db-$STAMP.pgc.part" || fail "pg_dump"
mv "$DEST/db/db-$STAMP.pgc.part" "$DEST/db/db-$STAMP.pgc"
note "database done: $(du -h "$DEST/db/db-$STAMP.pgc" | cut -f1)"

# --- 2. The volumes, second ---
#
# A file is copied when the backup has no copy of it, or when the original is
# newer than the copy. Everything else is left alone, which is what makes a
# daily run cheap: the first run moves everything and later runs move only what
# changed. Both tests are shell built-ins, so an unchanged file costs no
# process at all.
#
# The one case this misses is a file rewritten without its timestamp moving.
# Applications do not normally do that, but a tool that restores an archive in
# place can. After anything like that, copy the volume afresh.
#
# Files deleted in the live system stay in the backup. A copy that forgets
# whatever the original forgot cannot bring anything back.
#
# Note what is deliberately not used here: cp -n and cp -u. Their behaviour
# differs between implementations, and some of them quietly do nothing at all
# when the destination directory already exists, which produces a backup that
# reports success every night and never changes.
for volume in $VOLUMES; do
  note "copying volume $volume"
  mkdir -p "$DEST/volumes/$volume"
  docker run --rm \
    -v "$volume":/src:ro \
    -v "$DEST/volumes/$volume":/dst \
    "$HELPER" sh -c '
set -eu
cd /src
find . -type f | while IFS= read -r f; do
  if [ ! -e "/dst/$f" ] || [ "$f" -nt "/dst/$f" ]; then
    mkdir -p "/dst/$(dirname "$f")"
    cp -a "$f" "/dst/$f"
    echo x
  fi
done | wc -l
' > "$DEST/.copied" || fail "copying $volume"

  # The helper runs as root, so whatever it wrote belongs to root. Hand it
  # back, or the account that runs the backup cannot manage its own files.
  docker run --rm -v "$DEST/volumes/$volume":/dst "$HELPER" \
    chown -R "$OWNER" /dst || fail "chown after $volume"

  note "$volume done: $(du -sh "$DEST/volumes/$volume" | cut -f1) (copied this run: $(cat "$DEST/.copied"))"
done

# --- 3. Drop old generations ---
#
# Only the database dumps have generations. A volume copy is one growing
# directory, because every version of a file that ever existed is still in it.
ls -1t "$DEST"/db/db-*.pgc 2>/dev/null | tail -n +$((KEEP + 1)) | while read -r old; do
  note "removing old dump: $old"
  rm -f "$old"
done

note "finished $STAMP"

# When this runs from cron there is nobody watching. One file carries the
# answer to the only question that matters between runs: how long has it been
# since a backup last worked?
date -Is > "$DEST/LAST_SUCCESS"
