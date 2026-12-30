# Colanode Server (apps/server)

Colanode server is the authoritative sync, auth, and realtime layer for the local-first collaboration stack. Clients keep a local SQLite cache and sync mutation batches to this server; the server validates, persists, and broadcasts changes over WebSocket.

## Architecture overview

- **Runtime**: Fastify + Zod validation, WebSocket support, Redis-backed event bus, BullMQ jobs, Kysely/Postgres persistence.
- **Data model**: Nodes, documents, collaborations, reactions, interactions, and tombstones are revisioned streams with merge-safe CRDT updates.
- **Sync**: Clients push mutation batches; server writes to Postgres and emits events. WebSocket synchronizers stream incremental changes per entity type using revision cursors.
- **Storage**: File data is stored via pluggable providers (file system, S3, GCS, Azure). TUS handles resumable uploads.
- **Security**: Token-per-device authentication, rate limiting (IP + device + email), workspace authorization gates.

## Requirements

- Node.js 20+ (tests require this due to Vitest v4).
- Postgres with the pgvector extension.
- Redis (or compatible).
- Docker is recommended for local dev and required for Testcontainers-based tests.

## Quick start (local dev)

From the repo root:

```bash
npm install
docker compose -f hosting/docker/docker-compose.yaml up -d
```

From `apps/server`:

```bash
cp .env.example .env
npm run dev
```

## Configuration

The server reads configuration from a JSON file, or falls back to schema defaults in `apps/server/src/lib/config/`.

- `CONFIG` points to the config JSON file.
- `apps/server/config.example.json` is the recommended template.
- Values can reference `env://VAR_NAME` or `file://path/to/secret` for secrets.
- `postgres.url` is required and defaults to `env://POSTGRES_URL`.

Workspace creation defaults to `workspace.creation: "all"`. Set it to
`"allowlist"` and set `workspace.allowedCreatorAccountIds` to an array of
account IDs from this server. In allowlist mode, an empty array disables
Workspace creation for everyone. Use the exact `account.id` values, which end
in `ac`.

The policy applies to the Workspace create API and to personal Workspaces
normally provisioned on sign-in. Accounts outside the list can sign in, use
their existing memberships, and accept invitations. A successful sign-in
can return an empty Workspace list while the account has no memberships.

### Move attachments to an external storage

`storage.external` lists further storages, and new attachments can be moved to
them in the background. This is off until someone who manages the server
registers a storage, adds a rule and turns it on, under **Server administration
→ Storage & usage → External storage**.

```json
{
  "storage": {
    "provider": { "type": "file", "directory": "/app/data" },
    "external": [
      {
        "id": "file-server",
        "provider": { "type": "file", "directory": "/mnt/attachments" }
      }
    ],
    "transfer": { "identityDirectory": "/app/identity" }
  }
}
```

Only one server may change an external storage. It keeps the proof of that in
`storage.transfer.identityDirectory`, outside the database and the attachments:

- Give the directory a volume of its own that outlasts the container, as
  `hosting/docker/release.yaml` does. Every API instance of the same server
  needs it. Without the setting, no storage can be registered.
- Do not back it up together with the database or the attachments, and never
  copy it to another server.
- A server without a valid proof opens files in the external storages, but
  changes and deletes nothing there. That is how a test server on a copy of the
  database behaves, whether or not the original is running.
- After a move to another machine, or if the volume was lost, an administrator
  has to confirm this server under **External storage**. The previous server
  can then only read. When the storage has changed since the database was
  copied, it has to be checked first.
- After a restore from a backup, the server only reads until an administrator
  has checked the storage and let the server write again. See `hosting/backup/README.md`.

Copying the volume does not carry the proof along, but a snapshot of the whole
disk or virtual machine does. Do not start such a copy with the credentials of
the external storages.

### Manage Workspace creation from the app

For a server whose operators grant access as part of onboarding, set
`workspace.creation` to `"managed"` and add the operators' existing account
IDs to `administration.operatorAccountIds` in the server configuration. On a new
server, the first operator can register with
[a link instead](../../docs/first-operator.md).
Find an account's ID in the authenticated `POST /client/v1/accounts/sync`
response under `account.id`. Apply the configuration to every API instance
that serves the same database.

An active operator can open **Workspace creation access** under **Server
administration → Accounts** or on the invitation waiting screen. Enter an existing
account's email, select **Find account**, then grant or revoke access.
**Current Workspace creation grants** lists the accounts with a grant.
Choose **Revoke access** and confirm the account, or open **View history**
to see that account's changes with the operator and time. Use **Find account**
to open the history of an account whose grant has already been revoked.
Operators can create Workspaces without a grant, so an operator who signs in
with no Workspace gets one automatically. They are not in the list of grants.
To stop an operator, find the account and revoke access; that choice stays in
effect until access is granted again. An account removed from
`administration.operatorAccountIds` needs a grant like any other. Operators can
manage permissions even when they have no Workspace.

Grants take effect on the server as soon as they are saved. Users can reopen
the Workspace creation screen to refresh its availability. Revoking access
blocks new Workspaces, including automatic creation on sign-in. Existing
memberships keep their current access. The server records the target, operator,
result and time for each change in `workspace_creation_audit`. The `all` and
`allowlist` modes continue to use their configured policies.

### Limit personal Workspaces

Add `workspace.personal` to give each active account a separate personal
Workspace allowance. For example:

```json
{
  "workspace": {
    "creation": "managed",
    "personal": { "maxPerAccount": 1, "invitations": false }
  }
}
```

With this setting, team Workspaces still need a creation grant. The same
personal allowance applies to the Workspace created during first sign-in
and to manual personal creation. Set `maxPerAccount` to `0` to disable
personal creation. A reduced allowance applies to future creation. Inactive
and read-only personal Workspaces count until deleted. Workspaces created
before the kind field was added remain unclassified and keep their existing
access.

Setting `invitations` to `false` stops new members joining personal
Workspaces through direct invitations, page invitation links, or
reactivation of removed memberships. Current members keep access. The default is `true`. Apply the same
configuration on every API instance serving the database.

A personal Workspace can limit attachments using `workspace.personal.maxFileSize`
and `workspace.personal.maxStorageBytes`. Both are optional byte counts written
as decimal strings. The lower of the Workspace-wide file limit and the personal
file limit applies to each new file. The storage limit applies per personal
Workspace and counts saved attachments and the full declared size of unfinished
uploads. Page text, records, and account avatars are outside this attachment
budget.

Personal uploads use a fixed TUS length and reserve space before writing the
file. An existing reservation can resume with TUS HEAD and PATCH. A lower
limit applies to new reservations. Existing downloads and deletions continue
to work. Cancelling an unfinished upload or deleting an attachment makes that
space available after storage cleanup succeeds. The cleanup job can reclaim
abandoned reservations using the existing seven-day rule. Personal uploads
and file cleanup can use up to four additional PostgreSQL connections per
API process for per-file locks.

Configure Space creation independently with `workspace.spaceCreation`.

| Value               | Who can create a Space                                                                                      |
| ------------------- | ----------------------------------------------------------------------------------------------------------- |
| `members` (default) | Workspace members, admins, and owners                                                                       |
| `admins`            | Workspace admins and owners                                                                                 |
| `allowlist`         | Workspace members, admins, and owners whose membership ID appears in `workspace.allowedSpaceCreatorUserIds` |

Use membership IDs ending in `us` for the Space allowlist. A membership ID
belongs to one Workspace. The policy governs new Spaces. An allowed new
Workspace still includes its initial Home Space and Welcome page. Existing
Spaces continue to use their own viewing and editing permissions.

Workspace owners and administrators choose who creates Spaces in their
Workspace under **Workspace settings → General → Space creation**: all members,
administrators and people they choose, or administrators only. The server always
applies both policies when processing new Spaces, so a choice in a Workspace
never allows more than `workspace.spaceCreation` does. The settings show when the
server's policy keeps a chosen person from creating Spaces.

Only people with the Member role can be chosen. Being chosen adds nothing
except creating Spaces, and an Agent key can only create them while its owner
can. Someone whose role changes, including to No access, loses the permission
and does not get it back with the role. A suspended account cannot create
anything, and has the permission again when it is resumed unless it was removed
in the meantime. Who allowed whom is kept in the
[access history](../../docs/access-history.md).

### Show a notice to everyone

Server operators can set a one-line message under **Server administration →
General → Notice**, for example to mark a trial server or announce maintenance. It
appears at the bottom of the screen in every Workspace, on the Workspace
creation screen, and on the sign-in screen once a server is selected. Open
apps pick up a change within about a minute. A new server shows no notice, and
clearing the message hides it.

The message is part of the public `/config` response, so anyone who can reach
the server can read it without signing in.

### Turn off chat

Chat is enabled by default. Set `"chat": { "enabled": false }` on every API
instance serving the database and restart those instances to apply the setting.
The server stops chat activity and access to conversations, including through
sync, search, and attachment downloads. Conversation history stays in storage.
Set `enabled` back to `true` to restore access for users who still have permission.

Update the Web app and integrations before enabling this restriction. The
matching Web app hides cached conversations when it learns that chat is off
and rechecks access before displaying them after chat returns. Offline
clients learn the setting when they next connect. Older clients and Bridge
builds can retain previously downloaded copies. Clients that predate the
chat policy cannot keep the relevant content streams up to date while chat is
off. For Bridge, use a build with chat-policy-aware sync that rechecks
`cached-node-access` for cached pages and attachments, including MCP reads.
Limit organization access through integrations that lack this check before
enabling the policy.

To restore the default behavior, change the policy on the current API version.
Older server versions may ignore the restrictions.

## Code map

- `apps/server/src/api`: HTTP + WebSocket routes and plugins.
- `apps/server/src/data`: database + redis clients and migrations.
- `apps/server/src/synchronizers`: WebSocket sync streams by entity type.
- `apps/server/src/jobs`: background jobs and handlers.
- `apps/server/src/services`: email, jobs, and other infrastructure services.
- `apps/server/src/lib`: shared server logic and helpers.

## Tests

From `apps/server`:

```bash
npm run test
```

Notes:

- Tests use Testcontainers for Postgres (pgvector) and Redis. Docker must be running.
- Fastify route tests use `fastify.inject()` (no network ports).
- Shared test helpers live in `apps/server/test/helpers`.
