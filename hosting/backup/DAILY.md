# Daily backup to another place

Every night this sends the database and the attachments of a release deployment
to an [rclone](https://rclone.org) remote, such as a shared folder in Google
Drive, checks what arrived, and removes days that are no longer kept. The server
keeps running. It is paused for about a second, in which the database and the
list of attachments are taken at the same moment.

The [paired backup](README.md) keeps a second copy of every attachment on the
server's own disk. This one does not, so it needs little space there.

## What is on the remote

```text
LATEST.txt                      the last complete day
days/2027-01-05_043000/         one folder per day
  database.pgc                  the database, for pg_restore
  attachments.tsv               every attachment of that day, and its pack
  packs.txt                     the packs that day needs
  images.tsv                    the versions that were running
  missing-attachments.txt       in the database, but not on the disk
  COMPLETE                      checksums; without this file the day does not count
packs/2027-01-05_043012_….tar   attachments, as plain tar files
packs/2027-01-05_043012_….json  what is in the pack, with checksums
```

An attachment is sent once. Later days point to the pack that holds it, and a
pack is never written again. So an attachment that is deleted or damaged on the
server stays as it was in the earlier days. A pack is removed when no kept day
needs any of it.

Packs are about 1 GiB. Google Drive creates only about two files per second, so
50,000 attachments one by one take seven hours before a byte is counted.

Not included:

- **`.env`, your Compose files, the rclone sign-in**: keep them where you keep
  passwords.
- **The `caddy` volume**, with the keys of the internal certificate authority:
  see [below](#keep-the-certificate-authority).
- **The `identity` volume**: it must not travel with a copy. See
  [after a restore](#restore-on-an-empty-server).
- **Attachments in external storages**: each day lists them in
  `external-files.tsv`. See [the backup guide](README.md#attachments-in-external-storages).

The backup is not encrypted by this tool. Anyone who can open the folder can
read everything. An rclone `crypt` remote does not work here, because it does not
report the MD5 that every run compares.

## Set up

You need Python 3.11, Docker and rclone on the host. Sign in to the remote as
root, because the backup runs as root:

```sh
sudo rclone config
```

Install. `drive` is the name you gave the remote, and the folder is created:

```sh
sudo sh hosting/backup/install-daily.sh drive:tsuzunowa-backup
```

Make the first backup. It goes on when you close the terminal:

```sh
sudo systemctl start --no-block tsuzunowa-backup
```

See how far it is, and later how the last one went:

```sh
sudo tsuzunowa-backup status
```

Turn on the nightly run, at 04:30:

```sh
sudo systemctl enable --now tsuzunowa-backup.timer
```

To stop a run, use `sudo systemctl stop tsuzunowa-backup`. The next one goes on
with the packs that had arrived. After an update of Tsuzunowa, run the install
command again. Your settings stay.

## Settings

In `/etc/tsuzunowa-backup.conf`:

| Setting                | Default                            | Meaning                                                                      |
| ---------------------- | ---------------------------------- | ---------------------------------------------------------------------------- |
| `BACKUP_REMOTE`        | required                           | rclone remote and folder                                                     |
| `BACKUP_KEEP_DAILY`    | `7`                                | Days to keep                                                                 |
| `BACKUP_KEEP_WEEKLY`   | `4`                                | Weeks of which the last day is kept                                          |
| `BACKUP_KEEP_MONTHLY`  | `6`                                | Months of which the last day is kept                                         |
| `BACKUP_MAX_AGE_HOURS` | `36`                               | `status` calls an older backup too old                                       |
| `BACKUP_MIN_FREE_GB`   | `10`                               | Space that must stay free on the disk                                        |
| `BACKUP_KEEP_LOCAL`    | `2`                                | Databases, without attachments, that also stay on the server                 |
| `BACKUP_PACK_MB`       | `1024`                             | Size of a pack. One larger attachment gets a pack of its own                 |
| `BACKUP_DIR`           | `/var/backups/tsuzunowa`           | Work folder and local databases, in `daily/`                                 |
| `BACKUP_PROJECT`       | `tsuzunowa`                        | Compose project                                                              |
| `BACKUP_POSTGRES`      | `tsuzunowa-postgres-1`             | Database container                                                           |
| `BACKUP_WRITERS`       | `tsuzunowa-server-1`               | Containers that write, separated by spaces. These are paused                 |
| `BACKUP_VOLUMES`       | `tsuzunowa_uploads`                | Attachment volumes, separated by spaces                                      |
| `BACKUP_RCLONE`        | `rclone`                           | The rclone program                                                           |
| `BACKUP_HELPER_IMAGE`  | `python:3.13-alpine`               | Image that reads and writes the volumes                                      |
| `BACKUP_STATUS_DIR`    | `/var/lib/tsuzunowa-backup-status` | Folder of the [record for the server](#show-it-in-tsuzunowa). Empty for none |

What someone deletes in Tsuzunowa stays in the kept days, so with the defaults
for about half a year. A pack that holds other attachments that are still needed
stays longer.

Before anything starts, the run checks that the disk has room for the database,
the largest pack and `BACKUP_MIN_FREE_GB`. If not, it stops.

Point only one server at a folder. Give a test server another one.

## Notice when it stops

`sudo tsuzunowa-backup status` says when the last complete backup was made and
what went wrong since. It ends with code 1 if the last run failed or the backup
is too old. Every run is a line in `/var/backups/tsuzunowa/daily/history.jsonl`,
and its output is in `journalctl -u tsuzunowa-backup`.

A server that is down reports nothing. So look from another computer too: the
second line of `LATEST.txt` on the remote is the time of the last complete
backup. A script on another computer can also
[ask the server](../../docs/backup-status.md), and treat no answer as a problem.

A run that succeeds can still have something to tell, which `status` shows as
`ATTENTION`:

- **Attachments in the database are not on the disk.** They may be in an earlier
  day.
- **A pack is missing or damaged on the remote.** What is still on the server
  was sent again. The days that are named need the old pack: look in the trash of
  the remote.

## Show it in Tsuzunowa

Server operators can see the last complete backup, the history and the kept days
under **Server administration → Backups**. Without the steps below the menu is
not there.

1. After an update from a version without this, install the backup again. Your
   settings stay:

   ```sh
   sudo sh hosting/backup/install-daily.sh
   ```

2. Add `hosting/docker/backup-status.yaml` to the files with which you start
   Tsuzunowa. For example:

   ```sh
   docker compose -p tsuzunowa -f hosting/docker/release.yaml -f hosting/docker/backup-status.yaml up -d
   ```

   Add it to every later `docker compose` command for this deployment too.

The page fills after the next backup, also with the runs before it. To see it
right away, start one with `sudo systemctl start --no-block tsuzunowa-backup`.

After every run the backup writes `status.json` into
`/var/lib/tsuzunowa-backup-status`, and the server reads only that, through a
read-only mount. Everyone on the host can read the file. It holds the times,
results, numbers and days of the last 100 runs. Reasons for a failure are short
and leave out names of files, folders and the remote; `sudo tsuzunowa-backup
status` has the full text. For another folder, set `BACKUP_STATUS_DIR` in
`/etc/tsuzunowa-backup.conf` and `TSUZUNOWA_BACKUP_STATUS_DIR` in `.env` to the
same path.

A run that was killed, or that could not start because of a wrong setting, is not
in the history. The page then says that the last complete backup is too old.

An Agent or a script can read the same and tell people: see
[watch the backup](../../docs/backup-status.md).

## Keep the certificate authority

Only for `TSUZUNOWA_CERTIFICATE=internal`. Save it once. The file holds a private
key that your devices trust, so keep it with your passwords and delete this copy:

```sh
(umask 077; sudo docker run --rm --network none -v tsuzunowa_caddy:/data:ro python:3.13-alpine tar -c -C /data/caddy/pki/authorities local > certificate-authority.tar)
```

## Restore on an empty server

On a new host with Docker, Python and rclone, put back the Compose files and
`.env`, and sign in to rclone. `images.tsv` of the day names the versions; use the
same one, or a later one. Then:

1. Create the containers without starting them:

   ```sh
   docker compose -p tsuzunowa -f hosting/docker/release.yaml up --no-start
   ```

2. Only for an internal certificate authority, put it back:

   ```sh
   sudo docker run --rm -i --network none -v tsuzunowa_caddy:/data python:3.13-alpine sh -c 'mkdir -p /data/caddy/pki/authorities && tar -x -C /data/caddy/pki/authorities && chown -R 1000:1000 /data/caddy' < certificate-authority.tar
   ```

3. Install this tool with the same remote and folder as before:

   ```sh
   sudo sh hosting/backup/install-daily.sh drive:tsuzunowa-backup
   ```

4. Restore the last day. For another one, see `sudo tsuzunowa-backup list` and
   add its name:

   ```sh
   sudo tsuzunowa-backup restore
   ```

   If it stops for any reason, run the same command again, also when it was
   almost done. It goes on from where it was. Start the server only after it says
   `Restored`.

   It compares the row count of every table and the checksum of every attachment
   with the backup. It never writes over a server that holds data. It goes on
   only with what an earlier attempt marked as its own, in a comment on the
   database. Until the end, that database may be called
   `tsuzunowa_restore_in_progress`. If the command refuses to go on, it has
   changed nothing that was there, and says what it found.

5. If you [keep a list of suspended accounts](../../docs/account-suspension.md#keep-a-list-outside-the-database)
   in `/var/backups/tsuzunowa/suspended-accounts.txt`, it came back with the
   backup. If a different list was there already, that one was kept, and the one
   from the backup is next to it as `suspended-accounts.from-backup.txt`. Compare
   the two. They are not merged, because that would suspend people again who were
   resumed.

   Bring `suspended-accounts.txt` up to date. Add anyone who left since it was
   saved, and take out anyone who has been resumed. Then apply it before anyone
   can sign in:

   ```sh
   sudo cat /var/backups/tsuzunowa/suspended-accounts.txt | docker compose -p tsuzunowa -f hosting/docker/release.yaml run --rm -T --no-deps server node apps/server/dist/account-suspensions.js apply -
   ```

6. Start, and open a few pages and attachments:

   ```sh
   docker compose -p tsuzunowa -f hosting/docker/release.yaml up -d
   ```

Afterwards enter the secret of a [sign-in provider](../../docs/sign-in-provider.md)
again, if you use one, and let the server write to
[external storages](README.md#attachments-in-external-storages) again. To go on
with the nightly backup, turn on the timer. It continues in the same folder and
sends nothing twice.

Rehearse this on another machine before you rely on it. Leave the timer off
there, and the folder stays as it is.

## Test

```sh
python3 hosting/backup/test_daily.py
```

It uses synthetic data and a local folder as the remote, and removes what it
creates.
