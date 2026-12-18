# Inviting people from a CSV

`scripts/invite` adds everybody in a CSV to a workspace in one run. It is meant
for the day you open a workspace to a team, when adding people one at a time in
the app is the slow part.

It prints what it would do and stops. Only `--execute` changes anything.

## The file

```csv
email,role,note
ada@example.com,collaborator,Ada
grace@example.com,admin,"Grace, platform team"
alan@example.com,guest,Alan
```

`email` and `role` are required; `note` is for whoever reads the file and never
reaches the server. Columns may be in any order — the header names them.

A role is `owner`, `admin`, `collaborator` or `guest`. `none` is a workspace
role, but it means "no longer a member", so it is refused here.

Spreadsheets are fine: a byte order mark, CRLF line endings, and a comma inside
a quoted field are all read correctly. **Save as UTF-8** — a note written in
another encoding arrives as mojibake.

A row is reported and skipped, rather than stopping the run, when its address
is not an address, its role is unknown, or the address is already on an earlier
line. The report gives the line number so the file can be fixed and re-run.

## Running it

Credentials come from the environment, never from the command line, so they
stay out of the shell history:

```
TSUZUNOWA_MIGRATION_EMAIL=...
TSUZUNOWA_MIGRATION_PASSWORD=...
```

Look first:

```bash
node --env-file=.env.invite --import tsx scripts/invite/cli.ts <workspaceId> people.csv
```

This prints the counts by role and by email domain, lists the rejected lines,
and exits without contacting the workspace.

Then do it:

```bash
node --env-file=.env.invite --import tsx scripts/invite/cli.ts <workspaceId> people.csv --execute
```

People go twenty to a request, with a line per batch. **Re-running is safe**:
somebody who is already a member comes back unchanged rather than twice, so a
run that failed halfway can simply be repeated.

Set `TSUZUNOWA_API_URL` to reach a server that is not `http://localhost:3000`.

The account running this has to be an `owner` or an `admin` of the workspace.

## Being in a workspace is not seeing its content

Joining a workspace lets somebody sign in. Pages and databases live in spaces,
and a space is visible only to the people recorded against it. **Decide who
sees what separately from who may sign in** — inviting a hundred people does
not show them anything that has not been shared with them.

## Letting them see something

Inviting shows nobody anything. To open a space to everybody in the CSV, name
the space and the group the grant should belong to:

```bash
node --env-file=.env.invite --import tsx scripts/invite/cli.ts <workspaceId> people.csv \
  --space <spaceId> --group "Everyone" --space-role editor --execute
```

The group is made if it is not there yet, everybody in the CSV joins it, and
the group is given `viewer` or `editor` on that space. `--space-role` defaults
to `viewer`.

**The grant hangs on the group, not on each person.** Taking the space back is
then one action instead of one per member, and somebody who leaves the group
loses every space the group reaches — there is nothing to unpick space by space.

The dry run says who would gain access to what before anything is granted.

## Invitation email

Inviting queues an invitation email. It is sent only when the server has email
configured; with `email.enabled` set to `false` the message is dropped without
an error, and nobody is told anything.

```json
"email": {
  "enabled": true,
  "from": { "email": "no-reply@example.com", "name": "Tsuzunowa" },
  "provider": {
    "type": "smtp",
    "host": "smtp.example.com",
    "port": 587,
    "secure": false,
    "auth": { "user": "...", "password": "env://SMTP_PASSWORD" }
  }
}
```

A value may be written as `env://NAME` to read it from the environment, which
keeps the SMTP password out of the config file.

**Invitations work without email.** An invited person who does not yet have an
account gets a pending one, and registering claims it: the password they choose
is set on that same account, so the workspace they were invited to is waiting
for them when they arrive. They have to register **with the address that was
invited** — any other address creates a second account that belongs to nothing.
Say so in whatever announcement you send.
