# Import a large Notion ZIP

The bulk migration CLI reads a Notion export on a machine that can reach the
destination Tsuzunowa API. Export **HTML**, include subpages and files, and keep
the original ZIP. The CLI reads ZIP64 and Notion's ZIP-only envelopes, indexes
the whole tree, and transfers nodes and files in bounded batches. It needs no
Notion connection and does not send the source to an AI service.

The CLI is a preview for self-hosted Tsuzunowa. Start with a private test
destination and an account that can edit its saved parent page. Confirm who
can read that destination before applying. The CLI uses normal Tsuzunowa
permissions; it does not recreate Notion permissions.

## Setup

Use Node.js 24 LTS and install the workspace dependencies with `npm ci`. Save this configuration outside the
checkout. Set `output` to a private directory on local disk; it holds the
SQLite checkpoint and temporary copies of any nested ZIP parts. Keep enough
disk space for those parts and the checkpoint, and enough space in the target's
uploads storage for the referenced files.

```json
{
  "zip": "/absolute/private/location/Notion-Export.zip",
  "output": "/absolute/private/location/tsuzunowa-migration-run",
  "title": "Notion import",
  "target": {
    "apiUrl": "https://tsuzunowa-api.example.com",
    "workspaceId": "workspaceid",
    "userId": "workspaceuserid",
    "parentId": "savedpageid"
  },
  "batchSize": 25,
  "progressSeconds": 30
}
```

Use the origin of the Tsuzunowa API (HTTPS, or HTTP for localhost). For a
server that shares the Web address and serves the API under `/api`, use the
shared origin, such as `https://tsuzunowa.example.com`. The CLI reads
`pathPrefix` from the public server config before signing in. It checks
`/config` and falls back to `/api/config` when the root route serves a Web
page or is missing. An existing plan can use its original run configuration
and checkpoint after updating the CLI.

The destination requires a page ID. The root of the migration is created
underneath that page. Confirm the workspace user ID against the actual
signed-in account.

Set `TSUZUNOWA_MIGRATION_EMAIL` and `TSUZUNOWA_MIGRATION_PASSWORD` in a
private local env file. A pre-existing Tsuzunowa API session can instead be
supplied as `TSUZUNOWA_MIGRATION_TOKEN`. The CLI does not save these values in
its checkpoint. Keep the env file out of the checkout and agent context.

## Plan, apply, and verify

```sh
npm run notion:bulk -w scripts -- plan /absolute/private/location/run.json
node --env-file=/absolute/private/location/migration.env --import tsx scripts/notion-bulk/cli.ts apply /absolute/private/location/run.json
npm run notion:bulk -w scripts -- status /absolute/private/location/run.json
node --env-file=/absolute/private/location/migration.env --import tsx scripts/notion-bulk/cli.ts verify /absolute/private/location/run.json
```

- **Plan** writes only local state. It identifies pages, databases, rows and
  referenced attachments, counts rewritten links, and reports conversion
  warnings. Review the total attachment size, the destination's storage and
  per-file limit, and the reported differences before applying.
  The local JSON output lists oversized page and record bodies in
  `largeDocuments` with their paths, original request sizes, and the number of
  updates planned for each. `blockedDocuments` counts bodies with indivisible
  data, such as a link value that is itself too large. Planning still finishes
  and reports totals when such a body is present. Apply requires a plan with
  zero blocked bodies.
  When `maxFileBytes` is set, attachments above that size are listed in
  `oversizedFiles` with their archive paths, names and sizes. Planning
  finishes, those attachments are left out of the upload totals, and each
  reference becomes the attachment's name as text in the imported body. Set
  `maxFileBytes` to your destination's per-file limit to see the list before
  applying.
- **Apply** creates a new root, then creates nodes with IDs allocated during
  planning, uploads the referenced attachments with TUS, and writes the
  page and record bodies. A large body is saved as a series of bounded
  updates to its original destination ID. Each accepted update is
  checkpointed. Node creations and body updates are sent in batches of
  `batchSize`, bounded by the 8 MiB request cap, so a large import spends far
  fewer requests against the server's per-device rate limit. The same ID map is reused for every batch, so links
  across batches open the imported target. The recorded IDs and writes allow
  a subsequent run to resume.
  While it runs, apply writes a line to standard error at batch or file
  boundaries, at most once per `progressSeconds` seconds
  (30 by default, 0 to turn it off). Each line names the
  phase, how many operations are done, the time spent and an estimate of
  the time left in that phase. The document phase counts update rows.
  Once the server has imposed any rate limits, each line also shows how many times the run
  has been rate limited and how long it has waited in total. The line is read
  from the connection the run already holds, so following a run does not
  require opening its checkpoint, which would block it. The final report adds
  `rateLimitWaits` and `rateLimitWaitSeconds`, which separate the time the
  server made the run wait from the time the migration itself took.
- **Status** reports completed nodes, documents, and uploads between runs.
  **Verify** signs in again and checks the server's saved hierarchy, document
  blocks and links, database fields and records, attachment references, and
  original attachment SHA-256 hashes. Its page count includes the import root.

To pause, press Ctrl+C once and wait for the current operation to finish, or
run `apply --max-operations=N` with the option after the run configuration to
limit a maintenance window. To resume, run `apply` with the same ZIP,
configuration, and run directory. The CLI verifies the ZIP hash and the
destination binding and reuses the checkpoint. If a forced stop left a
`migration.lock`, verify the previous process has exited before removing
that lock file. After a forced stop, a `zip-parts-*` directory inside the run
directory may hold incomplete scratch copies. You can remove those copies
before retrying. Keep the SQLite checkpoint.

### Defer attachment readback

By default, `apply` reads each uploaded attachment back and checks its SHA-256
immediately. To move this check to the final `verify`, use:

```sh
node --env-file=/absolute/private/location/migration.env --import tsx scripts/notion-bulk/cli.ts apply /absolute/private/location/run.json --defer-upload-verification
```

The CLI still checks the uploaded byte count and records the source SHA-256.
`uploaded` counts transferred attachments, `attachmentsVerified` counts
attachments whose downloaded SHA-256 matched, and
`attachmentsPendingVerification` counts transferred attachments awaiting
that check. Run `verify` after applying to check every attachment's contents.

To resume, use the same ZIP, configuration, and run directory, with the flag
again to defer checks on the remaining uploads. The flag can be combined with
`--max-operations=N`. If a TUS creation response was lost, the CLI checks the
existing upload before attempting another creation. Existing checkpoints
upgrade in place.

The CLI pauses when the API returns a rate-limit response. Full verification
reads every imported document and original attachment, so plan time for a
large migration and its readback.

## Data and view fidelity

The importer keeps page nesting, basic formatting, referenced local media,
native databases and rows, and relative or identifiable Notion links that
point to pages included in the export. Missing local references are reported;
Notion links outside the export keep their original URL when present.

Each exported database gets a native **table** view. It keeps the exported
column order and row order, and uses pixel column widths when the source HTML
contains them. CSV properties become text. Gallery, board and calendar
configurations, filters, and hidden properties require source view metadata;
they are outside the ZIP migration. To improve fidelity in a connected
migration, Notion's [List views endpoint](https://developers.notion.com/reference/list-views)
can supply view metadata for accessible databases.

Check the plan warnings for CSV rows without paired body pages. A body can be
paired through the database's export folder, a body reference in the row, or a
matching link in the database's companion HTML table. When an export with
subpages placed at the archive root contains only a shared title, the importer
preserves the record fields and the standalone page separately. The plan counts
such rows together with missing bodies and conflicting matches before any writes.

Default archive limits are 100,000 entries and 100 GiB of expanded data
(including wrapper parts). The maximum nesting of ZIP-only envelopes is
three, and individual HTML/CSV entries are limited to 16 MiB. Body write
requests are capped at 8 MiB, and large documents use multiple requests. Use
`maxEntries`, `maxExpandedBytes`, or `maxFileBytes` in the run JSON to
match your environment. `maxFileBytes` skips and reports larger attachments
instead of stopping the plan. The archive-level limits do not override workspace or
proxy upload limits.

Licensed under [Apache 2.0](../LICENSE).
