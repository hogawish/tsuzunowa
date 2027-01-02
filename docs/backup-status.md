# Watch the backup

A server that [shows its daily backup](../hosting/backup/DAILY.md#show-it-in-tsuzunowa)
tells server operators how it is doing under **Server administration → Backups**.
An Agent or a script can read the same and alert people.

## Make a key

In **Account settings → Agent access management delegation**, a server operator
chooses the scope **Backup status only**, a name and an expiry date, and copies
the key once. The key can read the backup status and nothing else. Every
operator can revoke it under **Server administration → Agent access**.

When the key expires, the watcher is refused. Treat that as a problem to report,
and it also reminds you to make a new one.

## Ask

```sh
curl --fail --silent --show-error --max-time 30 \
  --header "Authorization: Bearer $TSUZUNOWA_BACKUP_KEY" \
  https://tsuzunowa.example.com/agent/v1/administration/backup-status
```

A server with a path prefix has it before `/agent`. The answer:

```json
{
  "state": "recorded",
  "overdue": false,
  "lastSuccessAt": "2027-01-05T19:31:35.000Z",
  "maxAgeHours": 36,
  "checkedAt": "2027-01-06T00:00:00.000Z",
  "runs": [
    {
      "finishedAt": "2027-01-05T19:31:35.000Z",
      "result": "success",
      "error": null,
      "warnings": [],
      "day": "2027-01-05_043000",
      "attachments": 1234,
      "sentFiles": 2,
      "sentBytes": 2048,
      "pausedSeconds": 0.6,
      "seconds": 95
    }
  ],
  "days": ["2027-01-05_043000", "2027-01-04_043000"]
}
```

- `overdue` is true unless a complete backup is known to be recent enough. The
  server compares it with `BACKUP_MAX_AGE_HOURS` of the backup. It is also true
  if there is no backup yet, or if the record cannot be read.
- `state` is `recorded`, `none` before the first run, or `unreadable`.
- `runs` has up to 100 runs and `days` the days on the remote after the last
  complete backup, both with the newest first. A `day` is named after the
  host's local time. All other times are in UTC.
- A server that was not told about a backup answers 404, and a key that is
  expired, revoked or for something else gets 403.

## Alert people

Ask once or a few times a day, and tell people in two cases:

1. `overdue` is true.
2. There is no usable answer: no connection, a timeout, another status than 200,
   or something that is not this JSON. Try again after a few minutes first, so
   that a restart of the server alerts nobody.

One failed run needs no alert. The next one may succeed, and `overdue` becomes
true if none does. Show `runs[0].error` and the `warnings` of the last run with
the alert, or in a daily summary.

**Run the watcher on another computer.** On the server itself it would stop
together with what it watches. Let it also report now and then that it is
running, because a watcher that has stopped alerts nobody either.
