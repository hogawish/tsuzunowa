# Agent API keys and access administration

## Responsibilities

A content key is associated with one Tsuzunowa account and an initial Workspace. It
contains an explicit list of Space grants, each read-only or read/write.
The server requires active account and Workspace membership, the Workspace
Agent access policy, a valid unexpired key, its Space grant, and the current
Space and node permissions for each request. A write also invokes the usual
node model's document/attribute write rules. The server follows the current
parent edges to the Space and locks the authorization rows through the
operation; stored root IDs and references alone cannot confer access.

Two optional capabilities allow Workspace and Space creation. Both default to
disabled on existing keys. Workspace creation uses the current account creation
policy and personal Workspace allowance. Space creation requires a permitted
Workspace and its current Space creation policy. A new Workspace and its initial
Home are committed together with the key's generated Workspace grant. New
Spaces automatically receive read/write scope on the creating key. Existing
other Workspaces and Spaces require explicit grants. An account's other keys do
not acquire those scopes, and the key owner and relevant Workspace administrator
can remove a generated Workspace grant independently. A Workspace-scoped
administrator only revokes its own Workspace's grant, including the key's initial
Workspace if the key has global creation authority or other generated Workspaces.
Local revocation of the initial grant cannot be reversed on that key; issue a
new key for that Workspace when appropriate. Key owners and server operators can
revoke the entire key. Workspace-only managers cannot change global creation
flags, name or expiry of a key that also has global authority. Workspace key
metadata and update responses show only the affected Workspace's scopes.
On rollback to an older schema, keys with a revoked initial grant are revoked in
full, as the old API cannot represent that restriction. Unrelated keys retain
their prior state.

Keys use a 256-bit randomly generated bearer secret. The server stores a
SHA-256 digest and compares it with a constant-time comparison. The issuing
account receives the secret once. When an access manager registers a key for
another account, it has no secret until that account claims it through its
own signed-in device session. The manager can edit and revoke the grant, and
cannot claim it on behalf of the target. Expired and revoked keys cannot be
reactivated. A new key is needed.

Account settings manages one's own content keys and management delegation.
Workspace settings manages the Workspace's keys, can revoke delegated
management keys, and can disable content-key access to the Workspace.
Server administration → Agent access shows server operators the key metadata,
usage history and revocation. Workspace creation access is under
Server administration → Accounts.

A separate management bearer (`tzn_manage_`) can be issued by a Workspace
owner/admin for that Workspace, or a [server operator](first-operator.md#who-is-an-operator)
for the server. Its authority is checked against current membership and operators
on every request. It can list membership and key metadata,
register pending keys for any member account in its scope, edit/revoke
content grants, revoke management keys, and set existing Workspace roles.
The owner's role and the manager's own role are protected, and Workspace
admins cannot assign or change another administrator unless they are the
owner. Space direct collaborator changes require the manager to be a live
Workspace administrator and direct Space administrator, and cannot change
the manager's own access. Server management keys do not intrinsically grant
Space access. Management keys have no content or normal device endpoint
authority and cannot mint further management keys.

A server operator can also issue a management key with the scope **Backup status
only**, on a server that [shows its backups](backup-status.md). It opens
`/agent/v1/administration/backup-status` and nothing else: no account, Workspace,
page or other key. A server management key can read the same. Like every key for
the server, it stops when its owner is no longer an operator.

Server administration → Agent access also includes Agent membership
administration. An operator looks up an active account by email and selects one of its active
Workspace memberships. A granted member, including a collaborator, can create
a membership-purpose management key in Account settings. This grants invitation,
member metadata and supported Workspace and direct Space role administration
within that Workspace. It does not grant server account approval, access-key
administration, or content operations. Self, owner and Workspace administrator
role protections apply, and direct Space changes preserve an administrator.
All Space ACLs and their membership metadata require either the manager's
current direct Space-admin authority or an explicit Space selection by
the server operator in the delegation form. This independent selection grants
membership administration only. It does not grant the manager content access.
It also limits restoration of a removed membership where retained direct,
group or page-share grants would reactivate access to protected Spaces.
The membership-purpose route also refuses removal of a member from the Workspace
when that member is the last active direct administrator of a Space.
Revoke the grant in Server administration → Agent access to disable all keys
issued under it.
A subsequent grant requires issuing a new membership-purpose key. To delegate
membership management in a newly created Workspace, first establish the
manager's normal membership there and explicitly grant the administrative role.
Workspace removal through any ordinary or Agent route advances the account's
Workspace membership generation in the same database transaction. Restoring a
membership through the existing normal client keeps its established human
permissions but does not revive older Agent content grants, Workspace management
keys or membership-purpose grants. A fresh key and, for membership managers, a
new explicit grant are required. Rollback permanently revokes affected keys that
the old schema cannot distinguish from the current membership generation.

## API and migration

The new routes are under `/agent/v1` (relative to any configured server
path prefix). They accept `Authorization: Bearer tzn_agent_…` for content
operations and `tzn_manage_…` for administration. Device-authenticated
management routes remain under `/client/v1/accounts/agent-keys`,
`/client/v1/accounts/agent-management-keys`, and the corresponding Workspace
and server administration routes.

- Content: session, Workspace scopes, Spaces, node metadata, immediate children, Page/Record
  bodies, Page/Record body text search, file download, text append, and
  record name/text-field update. Provisioning supports Workspace, private Space,
  Folder, Page, Database (text fields), and Record creation. Node rename and
  replacement of one existing unformatted text paragraph also use revisions.
  Scoped attachments support fixed-length, resumable uploads and revision-checked
  insertion of a completed child file into its Page or Record.
  The document and record writers use the
  observed revision as a precondition and the existing CRDT persistence and
  event publication. A conflict requires reread before retry.
- Session resolution returns the original Workspace and user when its current
  grant is usable, otherwise the first currently permitted generated Workspace
  in ID order. For an active Workspace-creation key with no live Workspace scope,
  it returns the verified account and key IDs with null Workspace and user IDs.
  Use the Workspace list and explicit Workspace IDs for scoped content requests.
- Management: Workspace list (server-level), membership and key metadata,
  issue pending keys, update/revoke key scopes, update existing members,
  direct Space member role changes, and revoke management keys. A membership-purpose
  key additionally lists invitation status and Space membership metadata and can
  invite, resend or cancel outstanding invitations. Account verification continues
  under the server's configured mode. Metadata and
  recent operations are recorded without key secrets or content.
- The scoped endpoints are stateless. They neither create device sessions
  nor participate in the ordinary sync protocol or WebSockets. Unsupported
  operations, including collaboration management by a content key, node
  deletion and generic CRDT mutation, have no
  scoped route. Keys cannot be used in the normal client API or sync path.
  Scoped body reads omit arbitrary reference blocks and cached reference metadata.
  Only verified direct child file references with a completed, matching upload
  version, and databases that the key can read itself, are included.
  `omittedBlocks` counts the blocks that were left out. Authorized files and child nodes can be fetched by
  their live server identifiers.
- The first scope model grants full-Space access only through an account's
  direct or group Space membership. Page-share-only access within a Space
  and content review/publish remain follow-up work. The existing human client
  handles them with its own established permissions.

Apply the server migration with the normal software release process. Existing
device tokens and legacy Bridge credentials continue to work. The paired
Bridge feature uses a direct, stateless REST/MCP transport. For dedicated
Agent installations configure its trusted server URL and Agent-only mode.
For existing local installations keep legacy mode during migration and move
each client to the new scoped endpoint/key when verified. No legacy account
credential is necessary for scoped requests.

During migration, existing account-wide credentials retain the normal account
permissions. Issuing a new scoped key does not reduce the authority of an old
credential. Keep legacy access only for operations that still require it and
retire the old Agent credential after its permitted workflows are verified.
For a creation request whose response is lost, list the relevant Workspaces,
Spaces or children and reconcile before submitting another creation request.

### Formatted bodies

`/agent/v1/workspaces/{workspaceId}/nodes/{documentId}/body/blocks` writes a
Page or Record. Every method takes `blocks` and the observed
`expectedRevision`, and applies the same checks as the other body writes.

| Method | Effect                                               | Further fields                                                                                 |
| ------ | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| POST   | Inserts blocks                                       | `after`: `"end"` (default), `"start"` or a block ID. `expectedRevision` is null for a new body |
| PATCH  | Replaces a range, or deletes it if `blocks` is empty | `firstBlockId`, and `lastBlockId` for more than one block                                      |
| PUT    | Replaces the whole body                              |                                                                                                |

The response has the new `revision`, the `blockIds` of the new blocks at the
edited level and the number of `removedBlocks`. A range covers siblings and
everything nested in them. PATCH and PUT refuse to remove a block that this key
is not shown, such as a link to a page. Nothing records which key or person
wrote a block, so an editor key can change any block that it can read, as a
person with the same role can.

```json
{
  "expectedRevision": "12",
  "blocks": [
    { "type": "heading1", "text": "Plan" },
    {
      "type": "paragraph",
      "text": [
        "See ",
        { "text": "this", "bold": true, "link": "https://example.com" }
      ]
    },
    { "type": "taskList", "items": [{ "text": "Check", "checked": true }] },
    {
      "type": "table",
      "headerRow": true,
      "rows": [
        ["Name", "Hours"],
        ["A", "2"]
      ]
    },
    {
      "type": "columnList",
      "columns": [
        [{ "type": "paragraph", "text": "Left" }],
        [
          {
            "type": "container",
            "icon": "💡",
            "background": "blue",
            "text": "Right"
          }
        ]
      ]
    }
  ]
}
```

| Type                                            | Fields                                                                                                                                        |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `paragraph`, `heading1`, `heading2`, `heading3` | `text`, `background`                                                                                                                          |
| `bulletList`, `orderedList`                     | `items` of text or `{text, background, children}`; `orderedList` also takes `start`                                                           |
| `taskList`                                      | `items` of `{text, checked, background, children}`                                                                                            |
| `blockquote`                                    | `text`, `children`, `background`                                                                                                              |
| `container`                                     | `text`, `children`, `icon` (one emoji, or the ID of an uploaded icon that another container already shows), `background`                      |
| `toggle`                                        | `text`, `children`, `headingLevel` (1 to 3), `background`                                                                                     |
| `horizontalRule`                                |                                                                                                                                               |
| `codeBlock`                                     | `code`, `language`                                                                                                                            |
| `table`                                         | `rows` of cells, each text or `{text, background}`; `headerRow`, `headerColumn`                                                               |
| `columnList`                                    | `columns`, each a list of blocks; `widths`, one number for each column, such as `[1, 2]` for a second column twice as wide (equal without it) |
| `database`                                      | `databaseId` of a database that the key can read, `viewId`                                                                                    |

Text is a string, or a list of strings and objects with `text` and any of
`bold`, `italic`, `underline`, `strike`, `code`, `link`, `color` and
`background`. IDs, order and the stored structure are the server's task. One
request can hold 3,000 stored blocks (a table row, a cell and the paragraph in
it each count), 200,000 characters and 10 levels, and a body can grow to 4 MiB.

### Databases with typed columns

- `POST …/nodes/{parentId}/databases` takes `name`, `fields` and optional
  `views`. A field has a `type` (`text`, `number`, `boolean`, `date`, `url`,
  `email`, `phone`, `select` or `multi_select`), a `name`, and for the last two
  `options`. The response lists the generated IDs.
- `POST …/nodes/{databaseId}/records` takes up to 100 `records` of `name` and
  `values`, and stores all of them or none.
- `PATCH …/nodes/{recordId}/values` takes `expectedRevision`, `values` and an
  optional `name`. A null value empties a cell.
- `GET …/nodes/{databaseId}/records` and `PATCH …/nodes/{databaseId}/records`
  read and change up to 100 rows at once. See [Many rows](#many-rows).
- `GET …/nodes/{databaseId}/views` lists views. `POST` adds the `view` it is
  given, unless the database is locked.

```json
{
  "records": [
    {
      "name": "First",
      "values": { "Status": "Open", "Hours": 2.5, "Due": "2026-01-31" }
    }
  ]
}
```

```json
{
  "view": {
    "layout": "board",
    "name": "Open work",
    "groupBy": "Status",
    "filters": {
      "match": "all",
      "conditions": [
        { "field": "Hours", "operator": "is_greater_than", "value": 1 }
      ]
    },
    "sorts": [{ "field": "Due", "direction": "asc" }],
    "visibleFields": ["Status", "Due"]
  }
}
```

Columns and options can be given by name or ID; `name` means the title of a row
in filters and sorts. The layouts are `table`, `list`, `gallery`, `board` (with
`groupBy`), `calendar` (with `dateField`) and `timeline` (with `startField`, and
optionally `endField`, `scale` and `groupBy`). Computed, relation, person and
file columns, new columns in an existing database, and changes to an existing
view are not supported.

### Many rows

To change many rows, read them in pages and send the changes in batches. 5,000
rows take 50 requests to read and 50 to change.

`GET …/nodes/{databaseId}/records` answers with `items` and `nextCursor`. Each
item has the `id`, `name`, `revision`, `fields` and `rollups` that reading the
row by itself has. Send `nextCursor` as `after` until it is null.

- `limit` is 1 to 100, and 100 without it.
- A page ends early at about 1 MiB. One row that is larger comes by itself.
- Archived rows are left out unless `includeArchived=true`.
- Rows come in the order of their IDs. A row that is added while you read is on
  a later page.

`PATCH …/nodes/{databaseId}/records` takes 1 to 100 changes to rows of that
database. `name` and `values` are as for one row, and both are optional.

```json
{
  "records": [
    { "id": "…", "expectedRevision": "12", "values": { "Status": "Done" } },
    { "id": "…", "expectedRevision": "15", "values": { "Due": null } }
  ]
}
```

The answer has one entry for each change, in the same order:

```json
{
  "records": [
    { "id": "…", "status": "updated", "revision": "31" },
    { "id": "…", "status": "conflict" }
  ]
}
```

| `status`      | Meaning                                                       | Written |
| ------------- | ------------------------------------------------------------- | ------- |
| `updated`     | `revision` is the new one                                     | Yes     |
| `unchanged`   | The row already has these values                              | No      |
| `conflict`    | Somebody changed the row after it was read. Read it again     | No      |
| `locked`      | An editor must unlock this row in the app first               | No      |
| `archived`    | Someone has to restore it in the app first                    | No      |
| `unavailable` | It is not a row of this database, or the key cannot change it | No      |

**A row that cannot be written does not stop the others.** Rows do not depend on
each other, and each is only written over the revision that was read, so an
edit by somebody else is never overwritten. A request with a wrong column,
option or value, or with the same row twice, gets status 422, and none of it is
written.

If the answer is lost, send the same request again. Nothing is written twice,
and rows that the first request wrote are `unchanged`. `unchanged` comes without
a `revision` when the row was written after the revision you sent. Read the row
before you change it further, as somebody may have changed other cells.

The server works on one of these requests at a time for each key, and on three at
a time for all keys together. The others wait for their turn. Sending them side
by side is possible, but not faster.

### Number of requests

Each key can make 100 requests in 60 seconds, wherever they come from. The
server operator sets this with `rateLimits.deviceApi`. One batch counts as one
request. Other keys are not affected, even at the same address or behind the
same Bridge.

Requests without a key or with a wrong one are counted by address, with the
same limit. So is the first request of a key, or the first after an hour without
any.

Above the limit the status is 429, and `Retry-After` says how many seconds to
wait.

### Refused content

A request that cannot be stored gets status 422, and nothing of it is written:

```json
{
  "message": "Nothing was written. Correct the request and send it again.",
  "errors": [{ "path": "blocks[2].items[0].text", "message": "…" }]
}
```

Every write to something that is archived, or that is inside an archive, gets
status 409, also when it adds a child or a file. Nothing of it is written:

```json
{
  "message": "Nothing was written. This is archived. Restore it in the app before writing to it."
}
```

Reading the revision again does not help here. Someone who manages the Space
has to restore it first. Restoring changes the revisions, so read again before
writing. Reading an archive works as before.

Writing to a single locked page or record returns status 409. This includes changes
to the body, attachments, name and record values. The batch endpoint instead
returns `locked` for each locked row and processes the other rows. The message
says whether it is a page or a record.

```json
{
  "locked": true,
  "message": "Nothing was written. This page is locked. Ask someone who can edit it to unlock it in the app before writing to it."
}
```

An agent cannot lock or unlock a page or record. Reading a locked page or record, its body or the
list it is in says `"locked": true`, so an agent can tell before it writes. Pages
and other things inside a locked page have a lock of their own, or none, and can
be created and written as usual.

An older server answers these routes with 404. The earlier routes for text,
text fields and names are unchanged.

### Scoped file uploads

Create a pending file with `POST /agent/v1/workspaces/{workspaceId}/nodes/{parentId}/files`
and a JSON object containing `name`, `mimeType` and byte `size`. A file
can belong to a permitted Space, Folder, Page or Record. For retry-safe
creation, include a client-generated file ULID with the `fi` suffix as
`fileId` and the lowercase SHA-256 of the file as `sha256`. Repeating
that request returns the same file if its owner, parent, initial version,
original name, MIME type, size and digest match. A different binding is
refused. The server verifies that digest against stored bytes before Ready,
including if the file owner completes the attachment through normal TUS.
Use the returned
file ID at `/agent/v1/workspaces/{workspaceId}/files/{fileId}/tus` with
`Tus-Resumable: 1.0.0`. Send an empty POST with the fixed `Upload-Length`,
then PATCH with `Upload-Offset` and `application/offset+octet-stream`.
HEAD reports the saved offset, including after completion, and DELETE
cancels an unfinished allocation. Retry against the same file ID. An
existing pending allocation with completed bytes but no committed Ready state
must be cancelled and restarted. Saved files cannot be cancelled through TUS.

Every request checks the current scoped key, Workspace membership generation,
Space write grant, the file owner's identity and the current file version.
Personal Workspace size and storage quotas share the normal reservation
balance. The final request rechecks authorization before marking both the upload
and file node Ready in one database transaction. Old or unauthorized keys
cannot finalize a pending attachment. File names are stored as metadata.
Storage paths use server-generated identifiers and a safe extension.
The shared per-file upload lock uses a separate pool of at most 16 connections.
An unavailable lock returns 423, so the client can retry the same upload
at its current offset. Ordinary database queries and migration leases use
separate pools.

Use `POST /agent/v1/workspaces/{workspaceId}/nodes/{documentId}/body/files`
with `fileId` and the observed `expectedRevision` (null for a new
document) to insert a completed file directly owned by that Page or Record.
On revision conflict reread the body before retry. A repeated insertion at
the current revision is idempotent. The normal client receives file and
document updates through its existing sync path.

The paired Bridge offers small base64 MCP uploads and streaming TUS REST
for larger files. The protocol follows [TUS 1.0](https://tus.io/protocols/resumable-upload/1-0-x).
Filename, size, ownership and authorization checks follow the relevant
[OWASP File Upload guidance](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html).

A request admitted before a revoke can finish; the key row lock orders
revocation/scope changes with content operations. A new request after the
change is committed checks the new state. An already delivered response or
downloaded content cannot be recalled. The new API is designed for trusted
network origins with HTTPS outside the loopback environment.

### Static web pages

A key with read access can export a page, folder, database or row, with
everything below it, as the
[static web pages](static-site-export.md) that the app offers. The paths are
below `/agent/v1/workspaces/{workspaceId}`.

| Request                                | Purpose                                            |
| -------------------------------------- | -------------------------------------------------- |
| `POST /nodes/{nodeId}/static-site`     | Ask for an export                                  |
| `GET /static-sites/{exportId}?wait=30` | How far it is, or what is in it                    |
| `GET /static-sites/{exportId}/file`    | Fetch the ZIP. `Range` continues a broken download |
| `DELETE /static-sites/{exportId}`      | Stop it, or delete it                              |

The body of the POST is optional, and so is everything in it:

- `attachments`: `all` (default), `100mb` or `10mb` for those up to that size,
  or `none`.
- `everything`: `true` adds a table with all rows and columns to each
  database. By default the export has what the views show.
- `previous`: the content of `export.json` from an earlier export, to get only
  what changed. See [below](#updating-an-earlier-export).
- `wait`: up to 50 seconds to wait for the end.
- `download`: `true` answers with the ZIP itself if it is ready within `wait`,
  with its id in `X-Export-Id` and what is missing in `X-Export-Missing`.
  Otherwise the answer is the usual one with the id, and the export goes on.

A small page takes one request with `{"wait": 50, "download": true}`.

While it is written, the answer has `state` (`waiting`, `reading` or
`writing`) and `progress`. When it is `done`, `contents` counts pages,
databases, rows and attachments, `file` has the size, SHA-256 and time of
expiry, and `missing` tells what is not in it: attachments that could not be
read (listed with their ids and the reason, the first 200), attachments above
the chosen size, and databases that a page shows and the key may not read. `complete` is true when nothing is missing. When it is
`failed`, `error` says why.

Only what the key itself may read is included. **Unlike the other routes, an
export has the names of people:** the display names of those who appear on its
pages, such as in an assignee column or a mention. `contents.namesOfPeople`
counts them. It has no email addresses, pictures or ids of people, and names
nobody who does not appear.

Refused requests: 429 while another export is being written, 409 when five
are kept already, 507 when the disk is running low, 403 when the key may not
read everything in the archive any more, and 404 for exports of other keys and
expired ones. `static-site.request`, `static-site.download` and
`static-site.delete` are recorded with the key's other operations.

#### Updating an earlier export

The server hands out a program that keeps a folder up to date. It is one file
and needs Node.js 24 or later and nothing else:

1. Save `GET /agent/v1/static-site-folder.mjs`. It needs no key.
2. Put the key in the environment variable `TSUZUNOWA_KEY`.
3. Run it, the first time with an empty folder and later with the same one:

```
node static-site-folder.mjs --server https://tsuzunowa.example --workspace <id> --page <id> <folder>
```

It downloads what changed, deletes what is gone or hidden, and prints how many
files were `added`, `changed` and `removed`, with `contents` and `missing` as
above. The exit code is 0 when the folder is up to date. Otherwise the message
says what to do, and running it again is safe.
`--attachments` and `--everything` are as above. `--verify` also compares the
content of attachments that are in the folder. What happens when something
fails is in [Export as static web pages](static-site-export.md#updating-an-earlier-export).

Whoever applies an update without the program sends `previous`, and gets
`update` in the answer:

- `applied: true`: the ZIP has only new and changed files, below `new/`.
  `update.json` in it lists files to delete (`removed`) and attachments that
  only have another name (`renamed`, with `from` and `to`). **Unpacking the ZIP
  over the export is not enough, as nothing is deleted then.**
- `applied: false`: the list could not be used. `reason` is `damaged`,
  `other-page` or `other-format`, and the ZIP is a whole export.

## Validation

Synthetic API tests cover two keys for the same account, cross-Space and
cross-Workspace requests, search/children filtering, read-only rejection,
permitted write and normal device retrieval, revision conflict, scope update,
revocation, expiry, and membership removal. Tests cover management vs content
keys, manager scope, pending issuance and target-only claim, role management,
and server operator revocation. Provisioning tests cover creation policy and key
flags, independent generated scope, approved Page/Database/Record persistence,
revision conflict, membership delegation, and denial after revoke/regrant.
Attachment tests cover chunk resume and cancellation, personal quota,
download hashes, direct file reference placement, ordinary download compatibility
and revocation after physical bytes arrive but before the Ready transaction.
Bridge tests exercise forwarding and the
stateless MCP endpoint without sidecar credentials.

The next independent administrative change should reuse the existing
`workspace.creation`, personal Workspace allowance, operator configuration
and usage-capacity projections to implement role-based personal/shared
Workspace limits, user overrides, and aggregate attachment/DB/volume usage.
That change requires a separate migration and CI acceptance.

Security design references: [OWASP API1 Broken Object Level Authorization](https://api-security.owasp.org/editions/2023/en/0xa1-broken-object-level-authorization/),
[OWASP API5 Broken Function Level Authorization](https://api-security.owasp.org/editions/2023/en/0xa5-broken-function-level-authorization/),
[OWASP Authorization Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html),
[OWASP WebSocket Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html).
