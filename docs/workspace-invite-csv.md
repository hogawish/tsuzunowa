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

A role is `owner`, `admin`, `collaborator` or `guest`. The app shows
`collaborator` as **Member**. `none` is a workspace
role, but it means "no longer a member", so it is refused here.

Spreadsheets are fine: a byte order mark, CRLF line endings, and a comma inside
a quoted field, doubled quotes, and quoted LF/CRLF notes are all read correctly. **Save as UTF-8** — a note written in
another encoding arrives as mojibake.

A row is reported and skipped, rather than stopping the run, when its address
is not an address, its role is unknown, or the address is already on an earlier
line. The report gives the line number so the file can be fixed and re-run.

Malformed quoting, duplicate or empty headers, and records with a different column count abort the entire file before login or any write. Header names, roles and addresses are trimmed and compared without case.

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
and exits without contacting the workspace. This is local CSV analysis only: it does not verify credentials, workspace state, target permissions, existing groups or grants. Execution verifies these before inviting in group mode.

Then do it:

```bash
node --env-file=.env.invite --import tsx scripts/invite/cli.ts <workspaceId> people.csv --execute
```

People go twenty to a request, with a line per batch. **Invitation-only reruns are idempotent**:
somebody who is already a member comes back unchanged rather than twice, so a
run that failed halfway can simply be repeated.

Set `TSUZUNOWA_API_URL` to an HTTP(S) origin to reach a server that is not `http://localhost:3000`. A trailing `/` is normalized. Credentials, paths, queries and fragments in this URL are rejected before any request. Non-loopback servers require HTTPS by default. For an intentionally trusted legacy HTTP deployment, explicitly add `--allow-insecure-http`; this sends credentials without TLS and never relaxes the other URL checks. There is no automatic HTTP fallback. Loopback HTTP (`localhost`, `127.0.0.0/8`, `::1`) is allowed by default.

The account running this has to be an `owner` or an `admin` of the workspace.
Only an `owner` can invite somebody as `owner` or `admin`; for anybody else those
rows are reported as errors and the rest are invited.

## Being in a workspace is not seeing its content

Joining a workspace lets somebody sign in. Pages and databases live in spaces,
and a space is visible only to the people recorded against it. **Decide who
sees what separately from who may sign in** — inviting a hundred people does
not show them anything that has not been shared with them.

## Letting them see something

Inviting shows nobody anything. To open a space to everybody in the CSV, name
the target and the group the grant should belong to. Despite the flag name, `--space` accepts a Space or page ID; the server applies the same target-management permission checks, and grants apply to that target subtree:

```bash
node --env-file=.env.invite --import tsx scripts/invite/cli.ts <workspaceId> people.csv \
  --space <spaceId> --group "Everyone" --space-role editor --execute
```

A new group is created, confirmed invitees join it, and the group is given `viewer` or `editor` on that space. `--space-role` defaults
to `viewer`.

**The grant hangs on the group, not on each person.** Taking the space back is
then one action instead of one per member, and somebody who leaves the group
loses every space the group reaches — there is nothing to unpick space by space.

Group mode requires an active workspace administrator and target access-management permission. After login, read-only group and target checks run before creating a group or inviting anyone; the plan prints the workspace ID, target ID, requested role and recipients. The server checks target workspace and permission using its existing target-management API (spaces or pages).

An existing group name, including multiple matches, stops execution before invitations. Existing IDs are never reused, members are never added to existing groups, and existing grants are never changed or downgraded. The current API cannot enumerate all grants of an existing group, so safely limiting the effect of reuse is not possible here. Use a new batch name.

The group is created only after confirmed invitations, so the server can enforce its invitation policy before group creation. Its new ID is printed before membership changes. Group-mode reruns refuse that existing name without writes, including after partial failure; they do not automatically resume it. Inspect that ID, membership and target grant in the app before recovery. Do not blindly choose another name after an unknown outcome. A failed run may leave an empty group, invited workspace users, or some memberships. Transport/server errors may have committed writes; an unknown outcome is not a confirmed failure. Per-recipient errors and membership failures are reported separately. Successful recipients may still receive the requested grant when other invitations fail. Invitation response user IDs must have the server’s lowercase ULID plus `us` format and be unique across all records/chunks; malformed or repeated IDs stop before any group write. Before any grant, the CLI reads back the new group by ID and requires exact equality with the confirmed CSV recipient IDs. Any extra or missing member, unavailable group, or failed/uncertain membership write withholds the grant and reports the group ID and reason.

This CLI is not an atomic transaction across invitations and group operations. Avoid concurrent administration of the new batch group during a run; the API offers no conditional grant or membership update. Never use an old group ID to recover through this tool. Personal workspaces follow the same server invitation policy as invitation-only mode; allowed invitations may use group mode.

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
account gets a pending one. Registration claims it, subject to the server’s account approval policy (#110): the password they choose
is set on that same account, so the workspace they were invited to is waiting
for them when they arrive. They have to register **with the address that was
invited** — any other address creates a second account that belongs to nothing.
Say so in whatever announcement you send. With manual approval enabled, claiming an invited account still requires administrator approval before login. This CLI does not approve accounts, create personal workspaces, bypass authentication, or bypass workspace invitation policy. Existing memberships retain their role; changing the CSV role does not update an existing member.
