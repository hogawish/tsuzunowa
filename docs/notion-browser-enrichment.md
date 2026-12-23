# Supplement an imported database from Notion

This first browser release supplements **one existing Tsuzunowa database at a
time**. It preserves the imported text columns, record bodies, attachments and
hierarchy. It adds or reuses compatible People and select/status columns, then
adds saved table/board views whose settings can be represented completely.

The full large ZIP upload/plan/apply/verify workflow remains available through
the [bulk CLI](notion-bulk-zip.md). Moving that entire workflow into a browser
server job is the next stage. The current browser ZIP size limits still apply.

## Register a connection

A Notion Workspace owner creates a read-only internal connection and shares the
source databases with it. Enable **Read content**, and **User information with
email addresses** when People assignments are needed. A Tsuzunowa Workspace
owner/admin registers a descriptive name and the token in **Workspace settings
→ Notion connections**. Registration tests a read request. The administrator
must configure read-only capabilities in Notion; a successful probe does not
prove that the token has no write capabilities.

The server operator sets a stable encryption key in private configuration:

```json
{
  "notionMigration": {
    "encryptionKey": "env://NOTION_MIGRATION_ENCRYPTION_KEY"
  }
}
```

Use 32 random bytes encoded as base64. Keep this key outside the database and
back it up securely. Changing it without re-encrypting stored connections makes
those tokens unreadable. This option is optional; without it, existing ZIP
import and migration-record storage work, but connection registration is
unavailable. No deployment configuration is changed by this feature.

The token is encrypted with AES-256-GCM and bound to its Tsuzunowa Workspace.
It is never returned by connection listing, stored in client sync data, put in
the job payload, or included in migration reports. Administrators can replace
the token, stop/enable the connection, or explicitly delete it. Stopping it
prevents further requests and writes at operation boundaries. In-flight work
may already have completed and is reconciled when resuming. Deleting a
connection keeps migration records and imported content; use another
connection through a new preview to continue.

Database editors in that Tsuzunowa Workspace can select any registered enabled
connection. There are no per-connection user/group grants. Execution requires
both current destination database editing permission and source readability
through the chosen connection. The user's individual Notion login is not used.
An internal connection's readable source scope is therefore available to these
editors. Notion permissions are not recreated on the destination.

## Preview, apply and resume

1. Open **Database settings → Supplement from Notion / migration records**.
2. Explicitly select a connection and enter the source Notion database URL.
   If it contains several data sources, choose the intended collection.
3. Map a business key, or a combination of columns, between the two databases.
   Existing server ZIP ID mappings take priority when available. Otherwise rows
   must match uniquely in both directions across the entire selected database,
   not just the displayed page. Missing values, duplicate claims and unmatched
   rows become differences. Matching does not use fuzzy names.
4. Create a preview. This reads the source and stores a plan, bindings and
   differences on the server; it does not write to the destination database.
5. Inspect **Matched rows**, **Planned changes** and **Differences**, then select
   **Apply reviewed changes**. The plan hash binds the request to that preview.
6. Reopen the run to follow progress, pause, resume or recheck saved changes.
   The job continues on the server when the browser dialog closes. Current
   editing permission, connection state and destination membership are checked
   again. A changed source requires a fresh preview.

People are matched by trimmed, case-insensitive email to exactly one active
destination Workspace member whose role is not `none`. No users are invited.
Bots/groups, missing email and unmatched or duplicate identities are reported.
A cell is applied only when **all** of its source people resolve. Raw source
emails are not retained in the enrichment snapshot or report.

Original text columns remain. New native columns use distinct names when
needed, for example `Owner (Notion People)` or `Status (Notion)`. Existing
compatible columns can be reused, but different nonempty values are preserved
and reported. Notion property IDs are explicitly bound to destination field
IDs; select options are matched by unique labels. New IDs are stable across
repeated runs for the same source property and destination database.

The API snapshot reflects the current Notion values, which may differ from the
time of the ZIP export. The original text columns retain the ZIP values.
Formula/relation conversion, general text-column conversion, multi-select
sidecar creation, body repair, new-record sync and People-grouped boards are
outside this initial release.

Supported saved views use the shared CLI converter. By default, any conversion difference
in a view's filter, sort, grouping or presentation causes that view to be
skipped and reported. In the differences screen, users can explicitly select
an approximate copy of a particular view, then create and review a new preview.
That selection is stored in the plan; unsupported view types remain skipped. Existing views are preserved. The service never silently
opens a broadened view after discarding an unsupported filter.

Each write records its intent, reads back the saved value, and marks the
operation confirmed. Lost replies resume with the same IDs and reconcile the
saved result. Conflicting fields/values/views are reported rather than
overwritten. A pause keeps already saved work; it does not undo the import.

## Stored records and explicit deletion

Migration records have **no expiration or automatic cleanup**. The initial
release stores ZIP database/row ID mappings and enrichment comparison keys,
planned values, operation receipts and differences in PostgreSQL. It does not
upload or retain the original ZIP on the server. It does not copy record bodies
or attachment bytes into the migration log.

The browser importer durably queues mapping batches in its existing client job
store after creating the database nodes. They are sent after server sync and
retried after reconnect/reopening the client. **Queued** is distinct from
**received**: confirm reception in the database's saved migration records. A
partially imported tree remains available if an import fails.

Database editors inspect their database's records from its settings. Workspace
administrators can inspect all retained records, including orphan records
after database deletion, in **Workspace settings → Migration storage**. Lists
are paginated. The UI shows entry counts, entry-data size and contents before
the explicit deletion confirmation. The byte count describes stored entry
data; it is not the full PostgreSQL relation/index footprint.

Delete removes the selected run's mappings, comparison snapshots, plan,
receipts and differences. Resume and later ID-based matching from that record
are then unavailable. Imported content and saved connections remain. Active
runs must be paused and finish their current operation first. A small deleted
run ID marker prevents delayed client batches from recreating the deleted
record. There is no automatic destination deletion or bulk undo.

## Reports, compatibility and acceptance

The download uses the [common migration report](notion-migration-report.md),
`schemaVersion: 1`, `runner: browser`, and phase `enrich` (or `plan` for a ZIP ID
record). Server and client stream the report to storage; the screen requests
only one page of details. `verified` means the planned writes were read back;
it may include known skipped conversion differences. A ZIP ID record alone
does not verify the full imported content or attachments.

The CLI command names, configs, checkpoints and report format remain available.
The server and CLI use the same view-conversion engine and Notion read adapter.
When packaging standalone connected skills, also include
`packages/notion-migration/src/database-engine.mjs`, `notion-api.mjs`, and
`toggle-markdown.mjs` and `callout.mjs` at their
repository-relative paths. The legacy adapter still resolves its own installed
`fractional-indexing` dependency.

Run portable SQL/API tests with:

```sh
npx vitest run --config apps/server/vitest.notion.config.ts
```

They use an in-memory PostgreSQL engine, real node/CRDT writes and migration
tables, and synthetic Notion responses. Web tests cover explicit selection,
preview/apply, token clearing, record deletion confirmation, streamed report
download and deferred ZIP log delivery. Existing bulk and connected migration
fixtures cover CLI compatibility. A real Notion test database and disposable
destination should still be used for the company pilot; no production token,
company source data or existing deployment is needed for these automated tests.
