# Backing up the release deployment

For a nightly backup to another place, without stopping the server and without a
second copy on its disk, see [DAILY.md](DAILY.md).

A recoverable generation contains the PostgreSQL dump **and the attachments
from the same stopped-write window**. Dumping first while uploads are being
deleted or replaced is not sufficient. These scripts never stop an application.
They require the operator to stop every application, worker and external DB or
file writer, keep them stopped throughout the backup, and explicitly set
`BACKUP_MODE=quiesced`. Maintenance must be exclusive: do not restart writers
or run a second deployment against these resources during the window.

Use a local Linux Docker daemon, a local filesystem with hardlink and atomic
rename support, `sh` and Docker. Run as an account able to read all source files
(often root). The helper image is `python:3.13-alpine`; it needs no network at
runtime. S3/GCS/Azure storage and external/bind-mounted attachment stores require
their own coordinated snapshot procedure and are outside this script's scope.
Attachments that Tsuzunowa has moved to an external storage are not included
either: see [Attachments in external storages](#attachments-in-external-storages).

## Take a paired backup

The supplied distribution is `hosting/docker/release.yaml`, project `tsuzunowa`.
Pin the original project name for existing deployments. Do not substitute the
legacy `docker-compose.yaml`: that describes a different stack.

```sh
# From the repository root; inspect these identities before the first run.
docker compose -p tsuzunowa -f hosting/docker/release.yaml ps -a
docker inspect -f '{{.Name}} {{.Id}} project={{index .Config.Labels "com.docker.compose.project"}} service={{index .Config.Labels "com.docker.compose.service"}} running={{.State.Running}} {{range .Mounts}}volume={{.Name}} target={{.Destination}} {{end}}' tsuzunowa-postgres-1 tsuzunowa-server-1
docker volume inspect -f '{{.Name}} project={{index .Labels "com.docker.compose.project"}}' tsuzunowa_uploads

docker compose -p tsuzunowa -f hosting/docker/release.yaml stop server web
# Also stop any external writers, scheduled jobs and extra replicas.
BACKUP_MODE=quiesced sh hosting/backup/backup.sh
# Resume only after inspecting the backup exit status.
docker compose -p tsuzunowa -f hosting/docker/release.yaml start server web
```

The script checks Compose project/service identity, a running PostgreSQL,
stopped identified writers, existing volume project labels and writer mounts,
and absence of running volume consumers before and after copying. Volume names
are inspected before mounting, so a typo cannot create an empty successful copy.
These checks supplement the operator's quiescence assertion; Docker cannot
prove that no external DB connection or host process will write later.

| Setting               | Default                  | Meaning                                                              |
| --------------------- | ------------------------ | -------------------------------------------------------------------- |
| `BACKUP_MODE`         | required: `quiesced`     | Operator confirms the stopped-write window                           |
| `BACKUP_DIR`          | `/var/backups/tsuzunowa` | Private backup root                                                  |
| `BACKUP_KEEP`         | `7`                      | Positive number of complete DB/attachment pairs to retain            |
| `BACKUP_PROJECT`      | `tsuzunowa`              | Expected Compose project label                                       |
| `BACKUP_POSTGRES`     | `tsuzunowa-postgres-1`   | Identified source container                                          |
| `BACKUP_WRITERS`      | `tsuzunowa-server-1`     | All application/worker container names, space separated              |
| `BACKUP_VOLUMES`      | `tsuzunowa_uploads`      | Existing named attachment volumes, space separated; empty is DB-only |
| `BACKUP_HELPER_IMAGE` | `python:3.13-alpine`     | Python 3.11+ helper, may be pinned to a local image digest           |

`generations/GENERATION/` holds `database.pgc`, frozen table counts, source
container ID, immutable image ID and original image reference, role/database names, volume names, attachment trees and a
SHA256 `COMPLETE` manifest. A private pending directory is renamed into place
only after every copy and verification succeeds. `LAST_SUCCESS` is atomically
replaced with that generation's name. A failed dump/copy leaves both the
completed generations and `LAST_SUCCESS` unchanged. Retries use unique names.
A lock serializes backups and restore tests. After interruption, inspect any
stale lock or pending directory before removing it; never remove an active lock.

Unchanged attachments are verified by content and hardlinked into a new tree.
Changed files get new inodes; deleted files disappear only from the new tree.
Older pairs retain their contents until retention removes the entire pair.
All files are read to verify content, so disk reads scale with the full dataset;
copying and storage scale with changed files. No deployment speed claim is made.
Do not edit a completed generation: hardlinked files are shared between backups.
Protect the backup directory from other users; new directories/files are private.
SHA256 detects accidental corruption, not an attacker who can rewrite manifests.
Retention is post-publication maintenance; a retention failure reports nonzero
but the newly completed backup remains the successful generation.

For scheduling, put the explicit maintenance window in a reviewed wrapper with
failure handling and a resume trap. Monitor the exit status and the age of the
`LAST_SUCCESS` generation. Copy complete pairs to independent storage as well;
encrypt sensitive backups before uploading them.

## Attachments in external storages

A backup does not contain the attachments that were moved to an external
storage. Each generation lists them in `external-files.tsv` (storage, size, name
in the storage), and the script says how many there are. Back that storage up on
its own, for example with snapshots of the file server or versions in the bucket.

Never add the volume of `storage.transfer.identityDirectory` to
`BACKUP_VOLUMES`. It says which server may change the storage, and must not
travel with a copy.

A deleted attachment stays in the storage for
`storage.transfer.keepDeletedDays` (30 days). Set it to at least the age of the
oldest generation that you keep, or files that a restored database still names
may be gone.

After a restore, the database is older than the storage. The server notices, and
only reads from the storage: attachments open, new ones stay on the server, and
nothing is deleted outside. To go on:

1. If another server wrote to the storage until now, first take that right away
   from it at the storage: revoke its key, or its permission on the file server.
2. Give this server a new key that may write, if it needs one, and restart it.
3. Open **Server administration → Storage & usage → External storage** and choose
   **Check storage**. It compares the storage with the database, and also watches for
   some minutes whether another server is still writing there. If one is, this
   server cannot take the storage over.
4. If it offers **Reconnect files**, choose that. These were moved after the
   backup and are no longer on this server.
5. Files that are missing have to come from a backup of the storage. Put them
   back under the name they have in `external-files.tsv`, then check again.
6. Choose **Let this server write**. Files in the storage that the database does
   not know, such as those added after the backup, stay there.

Do not leave out step 1. The check only notices a server that is at work. One
that is running, but cannot reach the storage for all of the check, goes
unnoticed, and this server is then let write. While the old key still works, two
servers may write to the same storage once the other one reaches it again. That
one is meant to notice and to only read from then on, but only the key makes sure
of it.

The same steps let a server write that was moved to another machine, or whose
identity directory was lost.

### Test servers

Never give a test server a key that may write to the storage. Give it one that
may only read, such as an S3 key without permission to put or delete objects, or
a file server that is mounted read-only. It can then open the attachments, and
the storage itself refuses everything else. If the test server need not open
them, leave the storage out of its configuration.

This is what protects the files. The server also checks by itself, but that is
only there in case the key was forgotten, and has the limit described above. If a
test server got the storage by mistake, the one that people use can only read.
New uploads stay on it. Revoke the key of the test server, then follow the steps
above on the server that people use. Files outside that were deleted on the test
server are still there for `storage.transfer.keepDeletedDays`, counted from the
mistake at the earliest.

## Verify a fixed generation

```sh
ROOT=/var/backups/tsuzunowa
GEN="$ROOT/generations/$(cat "$ROOT/LAST_SUCCESS")"
sh hosting/backup/restore-test.sh "$GEN"
```

This validates every recorded SHA256 and the complete file set, then restores
into an isolated, uniquely allocated PostgreSQL container/volume with no network
or published ports. It never queries the live deployment. `pg_restore` errors,
SQL errors, no application tables, missing/extra tables and any frozen row-count
difference fail the command. Legitimately empty tables are allowed when the
backup recorded zero rows. All temporary Docker resources are removed on exit.
The recorded immutable source image ID must be locally available (retain/export
the image with the backup for disaster recovery); `RESTORE_IMAGE` can select a
compatible image with the same required extensions (the release uses pgvector).
Counts plus file checksums are a smoke test; application-level reference checks
and operational recovery rehearsals remain useful.

## Recover the release deployment

First run the restore test. Choose one fixed `GEN` and keep it throughout the
recovery; do not follow a moving `LAST_SUCCESS`. Take and separately preserve a
paired backup of the current state for rollback. Preserve the Compose files,
configuration and any externally managed keys as well: the data backup does
not include them. Keep all writers stopped and retain the old database and old
uploads volume until the recovery has been accepted.

The following example is for the **unmodified release defaults** (`colanode`
role/database). Verify the live container's labels and configuration first.
Use the same Compose project/files and any existing overrides for every command.
The restoration writes to a new uploads volume and a newly created database;
the previous database is renamed for rollback.

```sh
(
set -eu
umask 077
ROOT=/var/backups/tsuzunowa
GEN="$ROOT/generations/REPLACE_WITH_FIXED_GENERATION"
sh hosting/backup/restore-test.sh "$GEN"
[ "$(cat "$GEN/role")" = colanode ]
[ "$(cat "$GEN/database")" = colanode ]
[ "$(cat "$GEN/volumes.list")" = tsuzunowa_uploads ]
[ ! -e hosting/docker/restore.override.yaml ]
# Hold the same lock while reading this generation so retention cannot remove it.
mkdir "$ROOT/.lock" || exit 1
trap 'rmdir "$ROOT/.lock"' EXIT

docker compose -p tsuzunowa -f hosting/docker/release.yaml stop server web
# Stop every external writer, too. Take/preserve a current paired backup BEFORE
# acquiring this lock; do not proceed if that rollback backup was unsuccessful.
STAMP=$(date -u +%Y%m%d%H%M%S)
OLD_DB="colanode_before_restore_$STAMP"
RESTORED_UPLOADS="tsuzunowa_restored_uploads_$STAMP"
docker volume inspect tsuzunowa_uploads >/dev/null || exit 1
if docker volume inspect "$RESTORED_UPLOADS" >/dev/null 2>&1; then
  echo 'restore target volume already exists; choose a new name' >&2
  exit 1
fi
docker volume create --label com.docker.compose.project=tsuzunowa "$RESTORED_UPLOADS"
SCRIPTS="$(pwd)/hosting/backup"
docker run --rm --network none \
  --mount "type=bind,src=$GEN/volumes/tsuzunowa_uploads,dst=/src,readonly" \
  --mount "type=volume,src=$RESTORED_UPLOADS,dst=/dst" \
  --mount "type=bind,src=$SCRIPTS,dst=/scripts,readonly" \
  python:3.13-alpine sh -ec 'cp -a /src/. /dst/; chown -R 1000:1000 /dst; python /scripts/files.py compare /src /dst'
# The release server runs as node (UID/GID 1000); adapt ownership if customized.
# Reconfirm the exact release identities and stopped writer before DB changes.
[ "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}} {{.State.Running}}' tsuzunowa-postgres-1)" = 'tsuzunowa postgres true' ]
[ "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}} {{.State.Running}}' tsuzunowa-server-1)" = 'tsuzunowa server false' ]
# Confirm no active DB clients remain before renaming; failure must stop recovery.
docker exec tsuzunowa-postgres-1 psql -X -v ON_ERROR_STOP=1 -U colanode -d postgres \
  -c "ALTER DATABASE colanode RENAME TO $OLD_DB" || exit 1
docker exec tsuzunowa-postgres-1 createdb -U colanode -O colanode colanode || exit 1
docker exec -i tsuzunowa-postgres-1 pg_restore --exit-on-error --no-owner --no-acl \
  -U colanode -d colanode < "$GEN/database.pgc" || exit 1
# Refuse to replace an existing override, even if another operator created it.
set -C
cat > hosting/docker/restore.override.yaml <<EOF
volumes:
  uploads:
    external: true
    name: $RESTORED_UPLOADS
EOF
# Accounts suspended after this generation was taken are active in it. Suspend
# them again before anyone can connect; see docs/account-suspension.md.
docker compose -p tsuzunowa -f hosting/docker/release.yaml \
  -f hosting/docker/restore.override.yaml run --rm -T --no-deps server \
  node apps/server/dist/account-suspensions.js apply - \
  < "$ROOT/suspended-accounts.txt"
docker compose -p tsuzunowa -f hosting/docker/release.yaml \
  -f hosting/docker/restore.override.yaml up -d server web
)
```

The recovery stops before starting the server if the list of suspended accounts
is missing, empty or not applied in full. If no account is suspended, leave that
command out. If an address is `not found`, the account did not exist yet in this
generation: check the output, then run the last command by hand.

Check restored records and download attachments before accepting recovery. A
failed step leaves writers stopped: diagnose and either retry the new target or
switch back to the preserved old database and old volume as a pair. Keep using
`restore.override.yaml` for subsequent Compose commands and set `BACKUP_VOLUMES`
to the new volume name for future backups. Do not delete the preserved state
until you have validated recovery and another independent backup. For customized
storage paths, permissions, database roles or project names, adapt and rehearse
this procedure with synthetic data first.

## Regression test

```sh
python3 hosting/backup/test_backup.py
```

The test allocates its own containers/volumes, publishes no ports and uses only
synthetic data. It covers complete paired restore, changed/deleted attachments,
shared-inode isolation, a later-volume copy failure, nonexistent volume, wrong
stack/running writer, corrupt dump, missing/empty/mismatched table counts,
retry and retention. It does not touch an installed Tsuzunowa stack.
