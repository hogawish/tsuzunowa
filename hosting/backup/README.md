# Backing up a deployment

A Tsuzunowa server keeps what matters in two places: a Postgres database and a
volume of attachment files. Lose either one and the other is of little use, so
both are copied here, in an order chosen so that a backup is never internally
inconsistent.

Nothing in these scripts is particular to Tsuzunowa. They back up any Docker
stack that keeps its state in a Postgres container and some volumes; the
defaults are simply the names this project's compose file uses. They are plain
`sh` and need nothing installed but Docker, and they read everything through
the containers, so they never need the stack's `.env` or a password of their
own.

## Taking a backup

```sh
hosting/backup/backup.sh
```

That writes to `/var/backups/tsuzunowa` by default. On a deployment holding
roughly 75,000 pages and 22 GB of attachments, the first run takes under three
minutes and later runs about twenty seconds.

| Setting | Default | What it is |
| --- | --- | --- |
| `BACKUP_DIR` | `/var/backups/tsuzunowa` | Where backups are written |
| `BACKUP_KEEP` | `7` | How many database dumps to keep |
| `BACKUP_POSTGRES` | `tsuzunowa-postgres-1` | The database container |
| `BACKUP_VOLUMES` | `tsuzunowa_uploads` | Volumes to copy, space separated; empty means the database only |
| `BACKUP_HELPER_IMAGE` | `alpine` | Small image used to read volumes |

Backing up a different stack is a matter of naming it:

```sh
BACKUP_DIR=/var/backups/wiki \
BACKUP_POSTGRES=wiki-postgres-1 \
BACKUP_VOLUMES='wiki_files wiki_search' \
  hosting/backup/backup.sh
```

## Three decisions worth knowing about

**The database is dumped before the volumes are copied.** A dump taken
afterwards can name files the copy does not contain, and a backup that refers
to data it does not hold is not a backup. In this order the copy may hold a few
files the dump has not heard of, and a file nobody refers to costs nothing.

**A file is copied when the backup has no copy of it, or when the original is
newer.** Both tests are shell built-ins, so a file that has not changed costs
no process at all, which is what keeps a daily run to seconds rather than
minutes. The one case this misses is a file rewritten without its timestamp
moving — applications do not normally do that, but a tool that restores an
archive in place can, and after anything like that the volume should be copied
afresh.

**Deleted files stay in the backup.** A copy that forgets whatever the original
forgot cannot bring anything back. Volume copies therefore only ever grow; the
database dumps are what carry generations.

## Running it every day

```cron
PATH=/usr/bin:/bin
BACKUP_DIR=/var/backups/tsuzunowa
30 3 * * * /path/to/hosting/backup/backup.sh >> /var/backups/tsuzunowa/cron.log 2>&1
```

Nobody is watching at half past three, so each successful run writes the time
into `LAST_SUCCESS` in the backup directory. If that file is more than a day
old, something has been failing quietly:

```sh
cat /var/backups/tsuzunowa/LAST_SUCCESS
```

Until the deployment can send mail, that file is the only alarm there is. Once
`email` is configured, have the cron entry mail you on a non-zero exit.

## What this does and does not protect

Backups written to the same machine answer the common accident: something was
deleted or corrupted and needs to come back. They do not answer the loss of the
machine or its disk, because they go with it.

**Copy the backup directory somewhere else as well.** If that somewhere is a
storage service, encrypt the copy before it leaves: a backup is one object that
contains everything, and a single wrong share setting is enough.

## Restoring

Stop the stack first, so nothing writes while the data underneath it changes.

```sh
docker compose -f hosting/docker/docker-compose.yaml stop server web

# the database
docker exec -i tsuzunowa-postgres-1 \
  sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists' \
  < /var/backups/tsuzunowa/db/db-YYYYMMDD-HHMM.pgc

# a volume
docker run --rm \
  -v /var/backups/tsuzunowa/volumes/tsuzunowa_uploads:/src:ro \
  -v tsuzunowa_uploads:/dst \
  alpine cp -a /src/. /dst/

docker compose -f hosting/docker/docker-compose.yaml start server web
```

## Proving the backup is real

```sh
hosting/backup/restore-test.sh /var/backups/tsuzunowa/db/db-YYYYMMDD-HHMM.pgc
```

This starts a throwaway Postgres beside the live one, running the same image so
that the restore is not attempted by an older `pg_restore` than wrote the dump,
restores the dump into it, and compares every table's row count with the live
database. The live stack is only asked to count rows. The throwaway container
and its volume are removed afterwards, however the script exits.

On the deployment described above, restoring a 62 MB dump takes under a minute
and every table matches. Tables that record activity gain rows between the dump
and the comparison, so a small excess on the live side is expected; a live
count *lower* than the restored one would be the real warning sign.

Run it after changing anything here, and on a schedule besides. A backup nobody
has restored is not a backup, it is a belief.
