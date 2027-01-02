# Import a large Notion ZIP

The bulk migration CLI reads a Notion export on a machine that can reach the
destination Tsuzunowa API. Export **HTML**, include subpages and files, and keep
the original ZIP. The CLI reads ZIP64 and Notion's ZIP-only envelopes, indexes
the whole tree, and transfers nodes and files in bounded batches. It needs no
Notion connection and does not send the source to an AI service.

Mermaid code blocks with a language marker in the export retain the original
source, including indentation and line breaks. Tsuzunowa shows the diagram in
the imported page. Use **Code** to edit the source or **Split** to edit while
viewing the diagram. If the diagram cannot render, the code remains available.
An explicitly marked block with no source is listed in the plan's ZIP warnings.

To-dos keep whether they are done, and what is nested under them. Notion
exports every numbered item as a list of its own; items whose numbers carry on
become one list, and a list that starts later keeps its first number. Equations
are not drawn: their LaTeX source is kept as code and the plan's ZIP warnings
say so, as they do for a table of contents, which is left out. The export writes
every toggle as open, so which ones were closed cannot be restored.
An explicit imported restart at `1` keeps a non-rendered list attribute so a
later edit cannot silently join it to the preceding list. Ordinary new lists
retain the existing automatic joining behavior. Use a refreshed client for
these new list attributes and nested to-dos; older clients may omit them.

New plans convert supported Notion Callouts to Containers while keeping child
content and ZIP attachments. See [Callout migration](notion-callout-migration.md)
for supported decoration, difference reports and existing-checkpoint behavior.

Keep **Create folders for subpages** on when possible. In a flat HTML export,
the importer can recover a parent when a child-page block identifies the
exact exported page by its Notion ID. Top-level items stay directly under
the import root when the export layout or the Notion API identifies them
as top-level. Items with unresolved parents go under the
**Notion — Parent unresolved** page, with any confirmed children still
under their original parent. A flat archive with several possible roots
needs additional evidence to place them. The plan lists the affected paths
in `unresolvedParents`. Use a new plan in an empty output directory to
preview this layout for a previously planned ZIP.

If the original Notion pages are still reachable, run `harvest` after a first
`plan` with a read-only `NOTION_TOKEN`. It writes `notion-parents.json` for
unresolved archive items and `notion-rows.json` for the databases that may
own their row bodies. Set `parents` and `rows` to those files' absolute
paths and run `plan` again with a new empty `output`.

For iterative inspection of a large archive, `plan --reuse-zip-checks`
can reuse the recorded wrapped-part CRC-32 checks, and with
`--reuse-zip-checks=all` the recorded source SHA-256 as well, when file
identity and metadata match. This is an opt-in **preview**: those metadata
do not prove the bytes are unchanged. Its checkpoint and report are marked
as requiring a strict plan, and apply, verify, harvest, sync, enrichment
and repair operations cannot consume it. Set `zipCache` to share those
records and the extracted parts between output directories; see
[Reuse the checks made on an unchanged ZIP](#reuse-the-checks-made-on-an-unchanged-zip).

When the preview is ready, run ordinary `plan` (optionally with
`--harvest`) using the same ZIP, target and output. It verifies the source
and parts, replaces the preview without existing migration writes, and
only releases the hold after a complete strict plan. If the replan fails,
the hold remains. Use the same or a later CLI version for this workflow.
Harvest retries timeouts, transient HTTP failures and rate limits.
Harvest writes complete parents periodically and complete databases as
local JSON checkpoints. Rerun the same harvest to resume after an
interruption. Previously unreadable items are checked again. To refresh
successful results after the source has changed, run a new plan and harvest
in a new empty output directory.

Alternatively, start a new output directory and use `plan --harvest` with
the read-only `NOTION_TOKEN` to build the initial and final plans while
the same archive is open. An interrupted run reports
`phase: "planning"` and `pendingHarvestPlan: true` through `status`.
Resume that exact ZIP, target and output with `plan --harvest`; apply,
verify and repair remain unavailable until the final plan has been saved.
Existing completed plans retain their original node IDs.

Harvest also follows ancestors hidden in long, folded export paths.
If Notion identifies a named ancestor omitted from the ZIP and its parent
chain can be placed, the next plan creates a placeholder page containing
the original Notion link. The report counts these in
`notionStandInParents`. Original page contents still require migration
from the source. An item Notion places inside a database row stays in that
row. If the row's text does not show it, it is added at the end and counted
in `rowChildrenShown`. Inspect `unresolvedParents`, `notionApiHiddenParents`
and the harvest files for any remaining differences.

The API row ID
identifies the HTML body. The importer then pairs it with a CSV row only if
the comparable columns identify a unique match in both directions. Check
`rowBodyAssignments.notionApi` and the unresolved row-body differences. Use
`pairRowsByTitle: true` only when you have checked that the export needs
title-based row matching. Review `titlePairedRows` before applying that plan.

Before Notion's answer is used, a body is paired with the one CSV row that its
title and the values shown on its page fit. At least one value has to agree,
none may differ, and no other page may fit that row. `rowBodyAssignments.values`
counts these. Where two rows or two pages fit, nothing is chosen.

A database with several tables is read table by table, with the Notion API
version that knows them. The rows file lists each table under its own ID.

The CLI is a preview for self-hosted Tsuzunowa. Start with a private test
destination and an account that can edit its saved parent page. Confirm who
can read that destination before applying. The CLI uses normal Tsuzunowa
permissions; it does not recreate Notion permissions.

## Setup

Use Node.js 24 LTS and install the workspace dependencies with `npm ci`. Save this configuration outside the
checkout. Set `output` to a private directory on local disk; it holds the
SQLite checkpoint and cached copies of any nested ZIP parts. Keep enough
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

Optionally set `zipCache` to a private directory of its own, outside every
`output` directory. It holds the nested ZIP parts and a record of the
integrity checks made on the archive, so a later plan in a new output
directory finds them instead of writing the parts out again. See
[Reuse the checks made on an unchanged ZIP](#reuse-the-checks-made-on-an-unchanged-zip).

Use the origin of the Tsuzunowa API (HTTPS, or HTTP for localhost). For a
server that shares the Web address and serves the API under `/api`, use the
shared origin, such as `https://tsuzunowa.example.com`. The CLI reads
`pathPrefix` from the public server config before signing in. It checks
`/config` and falls back to `/api/config` when the root route serves a Web
page or is missing. An existing plan can use its original run configuration
and checkpoint after updating the CLI.

The destination requires a page ID. The root of the migration is created
underneath that page. Confirm the workspace user ID against the actual
signed-in account. New plans can be copied to separate output directories
before the first apply and applied with different destination settings. Apply
atomically binds the root parent, internal links and destination to the
checkpoint before sending any mutations. Resume and repairs use this bound
destination. Older plans remain bound to their original configuration.

Set `TSUZUNOWA_MIGRATION_EMAIL` and `TSUZUNOWA_MIGRATION_PASSWORD` in a
private local env file. A pre-existing Tsuzunowa API session can instead be
supplied as `TSUZUNOWA_MIGRATION_TOKEN`. The CLI does not save these values in
its checkpoint. Keep the env file out of the checkout and agent context.

## Combine individual ZIP exports

Use `zips` instead of `zip` to plan several individual HTML exports together.
All other settings and the plan/apply/verify commands stay the same:

```json
{
  "zips": ["/private/parent.zip", "/private/child.zip", "/private/tasks.zip"],
  "output": "/private/combined-run",
  "title": "Combined Notion import",
  "target": {
    "apiUrl": "https://tsuzunowa-api.example.com",
    "workspaceId": "workspaceid",
    "userId": "workspaceuserid",
    "parentId": "savedpageid"
  }
}
```

The original single `zip` configuration and its checkpoints retain their
behavior. A `zips` run has a separate selection format. Choose the complete
input set before planning; adding or removing a path requires a new output
directory. Reordering the same paths does not change the selection. Identical
ZIP bytes share one inventory, while every configured file is checked.

The importer uses confirmed Notion page, database and row IDs to combine
equivalent copies. Names alone do not identify a page or CSV. Different
relative paths are resolved inside each source ZIP, so equally named images
from different exports cannot replace one another. Duplicate document bodies
are compared after parsing, including properties and referenced media hashes;
CSV snapshots must have equivalent parsed values. This is conservative:
different formatting, row order or unresolved references can require review.
Within each ZIP, `X.csv` holds the rows its first view showed and its
`X_all.csv` sibling holds every row and column. They become one database, as in
a single-ZIP run: the view gives the order, and the rows and columns only
`X_all.csv` has follow. A duplicate document's attachments retain their file
classification even when that document is an excluded alias. The canonical
copy prefers confirmed parent/row-owner evidence over a standalone copy, so
folder relationships do not depend on which ZIP hash sorts first.

Use `plan --harvest` with your read-only `NOTION_TOKEN` to recover parents
across independently exported roots. It asks about apparent roots in every
source, including duplicate copies, and rebuilds the plan using the saved
answers. Ordinary links do not override harvested ancestry. Confirmed export
folder ownership that contradicts the API is held for review. Interrupted
harvest retains its checkpoint and blocks apply until the same command
completes. Without API evidence, unresolved parents retain the existing
unresolved-parent behavior.

When a real source database is present in another ZIP, proven Linked DB
references can reuse that database and its records. Missing or ambiguous
owners retain the existing table fallback and difference report; this mode
does not infer ownership from a matching title.

A workspace export and a page exported alone write the same page differently:
an embedded database as a link or as a table, files under other names, and
some properties only in one of them. These differences remain visible and are
held unless full content and reference evidence agrees. Equal copies prefer
the fullest export with confirmed hierarchy. ZIP entry times never establish
Notion content revisions; differing copies require explicit source selection.
One narrow representation equivalence is supported for home database embeds:
each participating export must contain the same complete CSV with explicit
`Body page` row IDs; the HTML table must match every scalar column, row ID and
row order. A plain known home reference may then identify that verified table.
Filter/sort settings, unknown children, missing CSVs and unexplained rows/values
remain conflicts. Relative media are not copied from another export by this check.

The rows of a database exported more than once are joined. The `_all` CSV is
the base, as any other CSV may hold only the rows one view showed. Columns and
scalar blank cells can be filled only for rows with a unique matching explicit
Notion row ID. Titles alone never establish row identity. Nonempty value
conflicts, duplicate column names, unmatched rows and archive-relative file
transplants are held; timestamps cannot authorize overwrites. Fully equal
tables remain deduplicated without inventing row identities. `source-rows-joined`
reports safe scalar supplements; unresolved rows cause a source conflict.
If each source contains an identical visible CSV plus its technical `_all`
sibling, their table names, visible/technical roles, complete parsed cells and row positions are compared as
one source set. Equal sets are joined as in a single-ZIP run; `_all` is not treated as a newer revision. A changed technical sibling,
ambiguous source set or unexplained attachment context remains held. Outer
folder names do not establish table identity. Relative attachment references
must resolve to equal bytes in each source namespace, or be missing in every
source; one-sided presence, different SHA-256 bytes or ambiguous paths are held.
Ordinary URLs, numbers, dates and parenthesized text remain literal cell values.

Review `sourceConflicts` in plan/status and the common
`migration-report.plan.json`. Different content, references, source kinds,
parents or explicit row owners are reported
with their source paths.
**Any source conflict blocks the entire apply**, including apparently safe
items. Select a consistent set or obtain a new export and plan in a new output
directory. Conflicting inputs are not silently resolved by ZIP order.

To take differing copies from one export, name it in `run.json`:

```json
{
  "zips": ["/exports/workspace.zip", "/exports/page.zip"],
  "preferZips": ["/exports/page.zip"]
}
```

List several to try them in order. Naming any bundle of a split export means the
whole export. Only differing content and references are settled this way; a page
with two parents, owners or kinds is still held, and so is a page of which no
preferred export has a copy. Each choice is reported as
`source-preferred-used` with the copies not used. For a table, it also counts
the rows only the other copies, or the `_all` table beside them, list: they are
left out of the table. Columns only the other copies have are named too,
unless the pages of the rows supply them. A page exported alone may hold only
the rows one view showed, and a workspace export may leave columns out, so
review both before apply. `preferZips` belongs to the plan and cannot change
afterwards.

The report's `source.archives` and checkpoint binding list each source path,
SHA-256 and size. `sourceSetSha256` identifies the content set; `zipSha256` in
the CLI output carries the same value for compatibility. The local checkpoint
also records original archive paths and canonical/alias/conflict decisions in
`zip_source_entries`. Apply checks all input fingerprints before destination
mutations. Keep the ZIPs unchanged throughout a run and retain the checkpoint
for resume; completed operations are not sent again.

Entry and expanded-byte limits apply to the whole set. Archive metadata grows
with entry count, but ZIP and attachment contents are streamed; inventory
readers close before the next source opens, and only active entry streams
reopen their ZIPs. The existing per-document parsing limit still applies.
Nested export parts use the existing checked local cache. Preview reuse still
requires a strict plan before writes. `--overlap-zip-hash` supports only a
single ZIP and is rejected for `zips`.

This path is available in the bulk CLI. The identity decision is a shared
module for future browser/Connector adapters; multi-file browser selection
and server upload jobs are not added here. No destination permissions or
Notion connection capabilities are changed by combining exports.

### Import a large export that Notion split into bundles

Notion divides a large export into numbered parts. It may offer them as one
download, or as several bundles that each hold some of the parts:

```text
example_Export-<export-id>-bundle-1.zip
  Export-<export-id>-Part-1.zip
  Export-<export-id>-Part-2.zip
example_Export-<export-id>-bundle-2.zip
  Export-<export-id>-Part-3.zip
```

A page, its images, its child pages and its database rows can be in different
parts, so the bundles only make sense together. Download every bundle Notion
offers and list them all in `zips`, in any order:

```json
{
  "zips": ["/private/bundle-1.zip", "/private/bundle-2.zip"],
  "output": "/private/large-run",
  "zipCache": "/private/zip-cache",
  "title": "Notion import",
  "maxEntries": 1000000,
  "maxExpandedBytes": 1099511627776,
  "target": {
    "apiUrl": "https://tsuzunowa-api.example.com",
    "workspaceId": "workspaceid",
    "userId": "workspaceuserid",
    "parentId": "savedpageid"
  }
}
```

If there is only one download, use `zip` as usual.

- **How bundles are recognized.** ZIPs that contain nothing but parts with
  the same export ID are read as one export. The ID comes from the part names
  inside each ZIP, so the downloaded files may be renamed. Do not unpack them
  or rename the parts. When the whole set is one export, the plan is the same
  as for a single ZIP holding all of its parts. Independent exports can be
  listed alongside the bundles and keep the behavior described above.
  The label is export-format evidence, not an authenticated manifest. Every
  physical ZIP is still fingerprinted, duplicate part numbers and paths stop
  planning, and changing an input after planning stops apply. Keep downloads
  from the same export request together; a label alone cannot prove provenance.
- **Missing parts.** The plan stops when a part number is absent below the
  highest one found, for `zip` and `zips` alike. This includes giving it only
  a later bundle. Set `"allowMissingParts": true` to plan an incomplete export
  on purpose; the report then lists `export-parts-missing`.
- **A missing final bundle cannot be detected.** The ZIPs do not state how
  many parts exist, so the first bundle on its own looks complete. The plan
  prints the numbers it found in `splitExports`, and the report carries
  `export-last-part-unconfirmed` with the last one. Compare it with the
  downloads Notion offered before applying. This also applies to a single
  `ExportBlock-...-Part-1.zip`. Reports and CLI output retain
  `sourceComplete: false`; even a successful destination readback has status
  `incomplete`, with `integrity.archiveChecksVerified` distinguishing ZIP
  byte checks from proof that all source parts were supplied.
- **Repeated parts and files.** The plan stops when the same part number is
  present twice. Notion may write one file into several parts; copies at the
  same path count as one file only after their streamed SHA-256 digests agree,
  in addition to size/CRC metadata and distinct-part checks. Only repeated
  candidates are read for this comparison, with digests cached for that
  fingerprint-checked inventory. The report
  gives their number as `export-files-repeated`. Different contents at one
  path stop the plan. Bundles from two separate export requests have different
  export IDs and are not joined.
  The extra candidate reads are included in archive-open timing, and happen
  again on strict apply; their digests are not trusted across runs.
- **Uploaded files.** Some exports keep uploads in
  `Export-<export-id>/attachments/` instead of beside their pages. HTML, CSV
  and ZIP files in that folder are attachments. They are not imported as pages
  or databases. Explicit upload ZIPs stay packed, even without an outer
  envelope. Nested ZIPs whose names identify numbered export parts are still
  opened. An unknown ZIP-only layout inside a part stops planning with its
  path rather than guessing whether it is an upload or another wrapper.
  A numbered wrapper mixed with non-ZIP content also stops before a new
  planning binding; legacy checkpoints retain the old inventory paths.
  Uploads without a supported imported attachment reference are counted in
  `unassignedExportAttachments` and reported as `export-attachment-unassigned`.
  This includes unreferenced files and unsupported file-property references.
  The importer does not guess an owning page; their bytes remain in the source
  ZIP for review. Existing oversized-file differences remain separate.
- **Limits.** `maxEntries` and `maxExpandedBytes` cover all bundles together.
  Directory preflight also has a shared `maxEntries` budget, including ignored
  entries. Part numbers must be canonical positive integers from 1 to 99,999;
  zero, leading zeroes and alternate numeric spellings are rejected. The total
  missing-number inventory is bounded by `maxEntries` before allocation.
  Each part counts once as a ZIP and again as its unpacked contents, so allow
  at least the combined size of the bundles plus the size of everything in
  them. For media-heavy exports that is a little over twice the bundles' size.
- **Disk space.** Beside the original bundles, allow about their combined size
  again for the extracted parts, plus the checkpoint. With `zipCache` the parts
  are written once and shared by every output directory; without it, each
  output directory gets its own copy. Pages and attachments are read from the
  parts and are not unpacked to disk. Listing the bundles in `zips` needs less
  space than wrapping them in another ZIP.

A plan completed by an earlier version read each bundle separately. If it has
not bound a destination or recorded any writes, apply refuses it: plan again
in a new empty output directory. A checkpoint with a destination binding or
prior writes can still resume using its original
IDs and paths; apply/status and `migration-report.apply.json` retain
`export-legacy-separated` and incomplete source status. It does not silently
repair missing cross-bundle hierarchy, links or files. Verifying an older
ZIP checkpoint without a checked part inventory reports
`export-legacy-layout-unchecked`, for single and multiple inputs alike. Running
apply with the original ZIPs checks their fingerprints and bounded inventory;
completed checkpoints send no new mutations. A plain ZIP can then verify
normally; a numbered export still cannot prove its final part exists.
To join the bundles, review a new plan rather
than replacing paths in an already applied checkpoint. An intentional subset
requires `allowMissingParts: true` during apply as well as planning.
Invalid envelope layouts are rejected before saving the planning fingerprint or
harvest/preview holds, so the input can be corrected and planned again in the
same output directory. Once a valid plan or attempted apply is saved, keep its
original inputs and checkpoint for resume.

## Plan, apply, and verify

Planning and read-back save the [local migration reports](notion-migration-report.md).

New plans also carry source identifiers (`notion.id`, `notion.url`) on
pages, databases and records when the export identifies them. Saved
projections, generated holders and anonymous CSV-only records have no
invented source identifier. For unresolved items with a planned node,
`import.reservation` records the difference codes from the migration report.
These properties are visible to readers of the node and may be edited by
authorized writers. A later sync must resolve identities uniquely and verify
the source before writing. Existing checkpoints and imported nodes are not
retroactively annotated by this change. Keep the same checkpoint when
resuming an existing run.

To keep one imported database up to date while moving to Tsuzunowa, see
[the one-way Notion sync preview](#sync-one-verified-database-from-notion).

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
  zero blocked bodies. Deep HTML documents preserve their hierarchy within the
  supported limit. The plan reports the deepest observed nesting and retains
  other plans when a document exceeds that limit or the parser stack. Review
  `nestingFailures` for the source paths. Apply remains blocked until those
  documents can be planned without loss.
  When `maxFileBytes` is set, attachments above that size are listed in
  `oversizedFiles` with their archive paths, names and sizes. Planning
  finishes, those attachments are left out of the upload totals, and each
  reference becomes the attachment's name as text in the imported body. Set
  `maxFileBytes` to your destination's per-file limit to see the list before
  applying.
- Before **apply** issues migration writes, it reads the effective single-file
  limit advertised by the workspace. If pending attachments exceed it, apply
  stops and writes `oversized-attachments.json` with their paths, sizes and
  owner IDs. Previously checkpointed uploads are excluded. A file exactly at
  the limit is accepted. Resume the same checkpoint after an administrator
  adjusts the limit, or deliberately review a fresh plan with `maxFileBytes`
  in a new output directory. `skipAttachmentsOver` [leaves them for later](#leave-large-attachments-for-later)
  on the same checkpoint. A fresh import allocates new IDs, so use a
  separate destination if the previous import already created nodes.
  Older APIs may omit the limit, and total storage limits still apply.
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
  blocks and links, database fields and records, and that the server holds
  every attachment that was sent. Its page count includes the import root
  and the parent review page if one was created. See
  [Verify a large import](#verify-a-large-import).

By default, up to four attachments are transferred concurrently. Set
`"uploadConcurrency": 1` in the run configuration for serial uploads, or
choose a value from 1 to 16 to suit the destination's capacity. The
operation limit includes uploads already in progress.

Node creation and document updates are also sent four batches at a time, set
by `"mutationConcurrency"` (1 to 8, default 4); 1 restores the serial
behaviour. A node is only sent once the server has taken its parent, because
the server reads a node's parent to decide whether it may be created at all,
and each document has at most one batch in flight. Its next updates are eligible only after that batch is recorded, preserving position order across retries and pauses.
The ceiling of 8 comes from the server, which answers each batch from a
Postgres pool of ten connections. Raising this also multiplies the requests
per minute the run makes, so check the server's `deviceApi` rate limit before
raising either concurrency. The operation limit includes batches in progress.

See [Measuring node creation](./notion-node-timing.md) for an opt-in breakdown
of client, server and database time on an isolated test import.

During apply, a transient connection failure or HTTP 408/5xx response can
retry the same mutation batch or resume an attachment from its recorded
upload intent and server offset. Rate-limit responses retain the existing
Retry-After handling. After the bounded retry attempts are exhausted, resume
using the same checkpoint. Definitive server refusals stop the run.

To pause, press Ctrl+C once and wait for the current operations to finish, or
run `apply --max-operations=N` with the option after the run configuration to
limit a maintenance window. To resume, run `apply` with the same ZIP,
configuration, and run directory. The CLI verifies the ZIP hash and the
destination binding and reuses the checkpoint. Concurrent runs against the
same local output directory are excluded by a SQLite lock held for the
entire run. The `migration.guard.sqlite` file remains in the output directory;
the operating system releases its lock automatically when a process exits.
Do not remove the guard file. The CLI also maintains `migration.lock` for
compatibility with earlier versions. On the same host and in the same PID
namespace, a subsequent run can reclaim a PID lock only when the recorded
process is confirmed to have exited. A live, unidentifiable or uncertain owner
still blocks recovery. If necessary, verify that no runner is active before
manually removing an unidentifiable `migration.lock`. Keep the run directory
on local storage and use a single host and PID namespace for all resumes.
Stop all older runners before upgrading the CLI for an existing run.
Extracted nested ZIP parts are kept in
`zip-parts/<source-sha256>/` inside the private run directory, or inside
`zipCache` when one is configured. On resume, the
CLI checks each cached part against the original ZIP entry's size and CRC-32;
missing, incomplete or corrupt parts are extracted again. Parts from a
different source ZIP are not reused. The cache can be deleted after a run
has stopped to reclaim local disk space; it is rebuilt if needed. Keep the
SQLite checkpoint. Older `zip-parts-*` scratch directories can also be removed
once their previous process has exited.

### Leave large attachments for later

Set `skipAttachmentsOver` in the run JSON to a number of bytes to import
without the attachments larger than that. One exactly at the limit is sent.
Without the setting, every attachment is sent.

```json
{ "skipAttachmentsOver": 20000000 }
```

A skipped attachment keeps its ID and its place on the page. Only its
contents are not sent. `skipped-attachments.json` in the output directory
lists each one with its ID, archive path, size and page, with the count and
total size. The plan writes it too, so the totals can be checked before
anything is sent. `status`, `verify` and the reports give the number as
`attachmentsSkipped` and `attachmentsSkippedBytes`, apart from pending and
failed attachments. Verification checks that each skipped attachment still has
its place at the destination.

To add them later, raise the limit or remove the setting, and run **apply**
with the same output directory. Only the attachments not sent before are sent,
to the same pages, and page bodies are not written again. Use the account that
made the import: the server accepts contents only from the account that created
the file. Verify again afterwards, with `--destination-in-use` when people have
been working in the pages. An attachment deleted since the import is named in
`attachmentsNotFound`, and the others are still sent. The run then stays
`paused`, and **verify** waits for it, because the server gives the same answer
for an attachment the account can no longer read.

This differs from `maxFileBytes`, which is part of the plan: it replaces the
attachment with its name as text, and a later run cannot add it.

### Reuse the checks made on an unchanged ZIP

Every plan reads the whole archive twice over: once to hash the source ZIP,
and once more to read each extracted part back and check its CRC-32. On a
131 GB export that is about 17.5 minutes and 18.4 minutes of a 60-minute
plan, and both answer the same question about the same untouched bytes each
time a plan is drawn again.

Left to itself, the CLI keeps those records and the parts in the run's own
output directory, where only another plan into the same directory can find
them. Set `zipCache` to a private directory of its own and they are kept
there instead, so a plan in a fresh output directory — which is what a new
plan uses — finds the parts already written out. Nothing is reused unless
a plan asks for it:

```sh
npm run notion:bulk -w scripts -- plan /absolute/private/location/run.json --reuse-zip-checks
npm run notion:bulk -w scripts -- plan /absolute/private/location/run.json --reuse-zip-checks=all
```

`--reuse-zip-checks` (the same as `=parts`) accepts the recorded CRC-32 of
each extracted part and still hashes the source ZIP, so every plan proves
the export itself has not changed. `=all` also accepts the recorded source
hash, and then nothing reads the original ZIP at all.

A reused check trusts what the file system reports about a file: its size,
modification and creation times, the time its metadata last changed, and its
inode and device. A record is accepted only when all of them still match,
the recorded CRC-32 and length still describe the wrapper entry, and, for a
part, the record was made from the same source fingerprint. Damage that
leaves every one of those untouched is not noticed. **A file on a network
share, or one another process may rewrite in place, does not qualify.**

The cache file carries a format version; a file of another format, or a
damaged one, is ignored and written again. Runs sharing the cache exclude
one another with an OS-backed SQLite guard, `zip-checks.guard.sqlite`,
through PID-lock recovery, writes and cleanup. Keep the guard file in the
cache directory. Concurrent cache writers wait for their turn, and the OS
releases the lock automatically on process exit. The
`zip-checks.lock` PID file is also maintained for compatibility. Cache
receipts are replaced whole.

**A plan drawn with the flag is preview-only, whether or not it found
anything to reuse.** Its checkpoint records how many checks of each kind it
took from the cache, and every command that writes refuses it; deleting the
JSON cache does not lift the refusal, because the mark is in the SQLite
checkpoint. `status` and `plan` still work, the plan reports
`integrity.verified: false` with the counts, and `status` and the plan
return them as `reusedChecks`. Earlier previews which recorded only their
preview hold report the counts as unknown. Run `plan` again without the flag, into the
same output directory or a new one, to replace the preview with a plan that
checked everything itself. That plan reads the parts back and checks them,
as it always did, but it does not write them out again: the cache keeps
them for every plan that follows.

### Overlap the outer ZIP check with node creation

By default, `apply` finishes the source SHA-256 check before writing any node.
Use this default for normal or production imports. The optional overlap mode
requires an operator-confirmed isolated test destination where incomplete
imports may remain. Add an explicit approval for the exact destination to
the local run configuration, matching its existing `target` values:

```json
{
  "overlapZipHash": {
    "isolatedTarget": {
      "apiUrl": "https://tsuzunowa-test.example.com",
      "workspaceId": "testworkspaceid",
      "userId": "testworkspaceuserid",
      "parentId": "dedicatedtestpageid"
    },
    "confirmIsolated": true,
    "acceptPartialNodes": true
  }
}
```

The CLI checks all four approved destination values before network access.
The operator must establish the isolation; the API does not identify a
deployment as production or staging. A loopback address alone does not
establish isolation. Both the explicit configuration and the command flag
are required. With a trusted plan and cached nested parts, opt in with

```sh
npm run notion:bulk -w scripts -- apply /absolute/path/to/run.json --overlap-zip-hash
```

**This can create nodes before a different export is detected.** Check the
destination and plan first. The CLI checks the configured destination and
selection, then reads each cached part in the planned cache directory and
checks its size and CRC-32 against the wrapper. A missing or damaged part
stops this mode before writes. Use ordinary apply to rebuild it. The original
ZIP and cached parts both remain on disk. Allow space for both, plus the
checkpoint and temporary files. Already compressed parts may take about
as much space as the wrapper.

The CLI then hashes the original ZIP while sending nodes from SQLite.
The two full archive reads stay sequential. Only the shorter of hashing and
node creation can be hidden, and competing disk activity may reduce the gain.
Attachments, document updates and successful completion (including a pause)
wait for a matching SHA-256. With no nodes left the normal checks run first.

If the hash differs, the source changes or the read fails, the CLI stops
scheduling batches and drains in-flight work. It keeps acknowledged writes
in the checkpoint and does not delete remote nodes. A forced exit can leave
the check unfinished. Use `status` to inspect `pendingZipCheck` and the recorded
counts. A pending or failed check blocks further processing with this CLI.
Do not downgrade the CLI or edit the checkpoint to bypass the hold.

Review partial writes and confirm that this is the intended destination and
plan. Restore the exact original export at its configured path. Only after
that review, run `apply /absolute/path/to/run.json --confirm-zip-recovery`
through the same CLI. This requires a held checkpoint and repeats the strict
SHA-256 and part checks before releasing it and resuming. It cannot be
combined with overlap mode. Run `verify` after completion. If the plan or
destination was wrong, keep the checkpoint for reconciliation and do not
resume it.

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
that check. Run `verify` after applying to check the contents of those
attachments.

To resume, use the same ZIP, configuration, and run directory, with the flag
again to defer checks on the remaining uploads. The flag can be combined with
`--max-operations=N`. If a TUS creation response was lost, the CLI checks the
existing upload before attempting another creation. Existing checkpoints
upgrade in place.

The CLI pauses when the API returns a rate-limit response.

### Verify a large import

`verify` reads every imported page, row and database, four at a time. Set
`"verifyConcurrency"` (1 to 16) in the run configuration to suit the
destination's capacity. It reports progress and the time left at the same
interval as **apply**.

When the server's request limit is reached, all requests wait together until
it is lifted. The run then continues by itself.

Attachment contents are not downloaded again by default. **Apply** already
compared each one with its SHA-256, and a page only names an attachment whose
contents the server holds, so a missing one still stops the run. Attachments
sent with `--defer-upload-verification` have not been compared yet, so
`verify` reads those. To read all of them again, for example after moving the
server's storage, ask for it:

```sh
node --env-file=/absolute/private/location/migration.env --import tsx scripts/notion-bulk/cli.ts verify /absolute/private/location/run.json --check-attachments
```

`attachments` counts the attachments that are there, and
`attachmentsReadBack` those whose contents this verification compared. The
report has the same numbers in `attachmentVerification`. As many are read at
once as `"uploadConcurrency"` allows.

A verification that stops before the end, on a difference, a lost connection or
Ctrl+C, keeps what it checked. Run it again to check only the rest. The result
then has `checkedSince`, the time the first part began: changes made since then
to pages already checked are not seen. Use `--from-start` to read everything
again. It also starts over after one that finished, after another attachment
was sent, and when a strict run follows one that allowed changes. A strict run
that stopped at an edited page can be continued with `--destination-in-use`.

## Sync one verified database from Notion

Use a Tsuzunowa API build from the same sync preview branch. Run the initial
ZIP import and `verify` first. Keep the same ZIP run configuration and
output directory so the sync can use the original record IDs.

Add a `sync` object to that run configuration.

```json
{
  "sync": {
    "databaseId": "<Tsuzunowa database ID from its URL>",
    "dataSourceId": "<Notion data source ID>",
    "since": "2026-12-13T08:00:00+09:00",
    "fields": { "<Notion property ID>": "Status" },
    "maxWrites": 100
  }
}
```

Set `since` to the time the ZIP export began, or an earlier confirmed time.
In Notion, retrieve the source database to find its data source ID. Each
`fields` key is a Notion property ID, and its value is the exact name of
a text column created by ZIP import. A title-only sync uses an empty
`fields` object. Once a sync has started, keep the database IDs, start
time, and field mapping fixed for this checkpoint.

Use a read-only Notion integration with access to the source database. Set
`NOTION_MIGRATION_TOKEN` alongside the existing Tsuzunowa migration
credentials in the private environment file.

```sh
node --env-file=/absolute/private/location/migration.env --import tsx scripts/notion-bulk/cli.ts sync /absolute/private/location/run.json --dry-run
node --env-file=/absolute/private/location/migration.env --import tsx scripts/notion-bulk/cli.ts sync /absolute/private/location/run.json
```

The sync matches existing records by the Notion ID preserved in the ZIP
path and checks the source data source against the imported database.
It updates titles and the mapped text fields. Notion text, numbers,
checkboxes, select and status labels, URLs, email, and phone values can
be rendered into a ZIP text field. It leaves document bodies, attachments,
views, People, and schema changes for a separate migration step.

Read `migration-report.sync.json` for the count of updated rows and the rows
that need review. `sync.columns` lists the mapped fields. A
`record-write-unconfirmed` entry identifies a row awaiting read-back.
Rows without an unambiguous ZIP ID, new Notion rows, and
archived rows can appear as differences. A change on the Tsuzunowa side in a
mapped value is a conflict and keeps the last completed watermark in
place. A paused or interrupted batch resumes with the same configuration.
If a request committed before its reply was lost, the read-back recognizes
that value before it considers another write. When a database has moved to
Tsuzunowa, stop running its Notion sync.

## Data and view fidelity

The importer keeps page nesting, basic formatting, referenced local media,
native databases and rows, and relative or identifiable Notion links that
point to pages included in the export. Missing local references are reported;
Notion links outside the export keep their original URL when present.

### Check page columns before applying a plan

Open a representative page with nested columns and another with three
columns in a test import. Check that text stays in reading order and that
links open the right pages from their original columns. The editor uses
equal widths and stacks columns when their container is 480 px wide or
narrower. Widen the container before diagnosing a missing layout.

The ZIP planner writes page columns into the document body. If an older
plan flattened a layout, upgrading the editor or running database
enrichment cannot restore it. Generate a fresh plan in a separate output
directory and compare it with the original checkpoint. For pages already
imported, check for subsequent edits before attempting a repair. Applying
a fresh import can create duplicate pages.

### Database fields and views

Each database gets a native **table** view with the exported column and row
order and any supported pixel widths from HTML. Properties with usable evidence
from a confirmed HTML row can retain types such as multi-select, select, number,
checkbox and date. A date column that holds ranges becomes two: the start keeps
the column's name and the last day goes to `<name>(終了)`. Ranges with a time of
day stay as text. Multi-select uses the exported tags and colors where
available; a row with only its CSV is split at the commas where every part is
an option the column is known to have. Ambiguous values stay as text, and any typed-field fallback appears
in the local report.

Where the exported rows cannot settle a column's type and the harvest holds
Notion's own schema for that database, the column is built from the schema
instead. Cells the resulting type cannot hold keep their text in a column
beside it named `<name>(文字列変換)`, so widening a type never drops a value;
without a free name for that column the column stays text, whole. It also stays
text where not one cell can be read as the type, as in a column of percentages.
The kept columns are hidden in every view the import makes and can be shown
from the view's column settings; `fieldsTypedFromApi` in the plan report counts
the cells in each. Web
addresses, email addresses and phone numbers can only arrive this way, since a
CSV cannot tell them from any other text.

A relation column names the rows it points at, rather than keeping their names
as text: every row has its ID by the time columns are built, and a relation
cell names the file the export wrote each target to. A row a column could not
be made to point at — one the export does not contain, or one in some other
database — is left out of the record entirely, its name included: a record is
read by everyone the database is shared with, who need not be able to see what
it names. Those names are listed in `relationsWithheld` in the plan
report, which stays with the run, and counted in
`relationsWithheldCount`. Where no
target of a column can be found at all, nothing says which database it points
at; the column is still a relation and stands empty. A row that becomes an
ordinary page, because its database is not settled, follows the same rule in
the table of values at its top: rows the import holds are links, and the
others are only in `relationsWithheld`, there without a `database`.

A rollup is plain text in the export, whether it shows the names of related
rows or something else of theirs. The names it holds are compared with the rows
that relations in the export point at. The name of one the import does not hold
is taken out and listed in `relationsWithheld`. Counts, sums, shares and dates
always stay. Other text in a row whose relations are all empty cannot be
checked, so it is left out and listed with the reason `not-checked`.

#### Formulas and rollups that go on calculating

An export has the results of formulas and rollups, not the formulas. With the
settings from `notion-rows.json` or `values`, the plan turns those it can into columns that
the app calculates. It then works out every row of the import and compares it
with the result in the export. **A column is only made when the results of all
rows are known and agree.** Otherwise the results stay as text, as before.

- Differences in how a value is written do not count: separators, percent signs,
  the number of decimals a column shows, or the wording of a date.
- Any other difference does, also in one row. An empty result agrees only with
  an empty one. A row that someone could not see during the export therefore
  keeps the column as text.
- A database without rows, or without the results of the column, has nothing to
  compare. No column is made. An export of a whole workspace lacks relations,
  formulas and rollups altogether; `values` supplies them.
- Results from `values` are not rounded and have to agree exactly.
- One row whose result is not known keeps the column as text too, also when all
  others agree. The results that are known stay as they are. An empty result
  that Notion gave is known. `unknown` in the report counts the rows by reason:
  `not-read` (Notion did not give the row, or not this value), `incomplete`
  (Notion did not give all of it) and `withheld` (it may name a row the import
  does not hold). For rows that were not read, or not completely, read the
  values again and plan again.
- The results of Notion are kept in `<name>(Notionの値)`, a text column that the
  imported views do not show. **Whoever can open the table can show it**, also
  where the calculated column asks for access to a related database.

A rollup needs its relation and the related database in the same import, and can
count rows or give the sum, average, minimum or maximum of a number column. A
formula cannot use lists, rows of a relation, the current time or a time of day.
A column that reads one that stayed text stays text too.

`calculations` in the plan report lists every formula and rollup: the new
column, or the reasons. For a column that differs it has the number of rows and
up to five examples, with values from the export. The reasons are `syntax`,
`column` (it reads a column that is not there or cannot be read), `function`,
`list`, `time`, `type`, `length`, `results` (nothing to compare), `unknown`
(the results of some rows are not known), `relation`, `aggregation` and
`different`. A column can have both of `different` and `unknown`.

A `notion-rows.json` from before this has no settings. The next harvest reads
the columns of those databases again, and not their rows.

A time of day is read on the clock the run's `timeZone` names. Notion writes a
time with no zone after it, so without that setting the machine running the
import decides, and the plan warns once that it did. A zone written in the cell,
as in `(UTC)` or `(GMT+9)`, is used instead; the HTML may show it where its
own `datetime` leaves it out. A row with only its CSV is read the same way,
from `March 4, 2030 11:26 AM`, `March 4, 2030 17:00` or `2030/03/04 17:00`.
A date such as `02/03/2026` does not say whether the day or the month comes
first, and other zone names are not read, so those stay text. A range with a
time in it gives the date columns its days, and its text is kept as well. When the row was made and
when it was last touched arrive as ordinary date columns, never as the app's
own created_at and updated_at, which here would show the day of the import.

To recover saved views or People assignments, use the optional API step below.

New ZIP plans record `databaseColumnTypes` in both
`migration-report.plan.json` and `migration-report.verify.json`, together
with the destination database and field IDs and field type.

- `sourceTypes` records types observed in the ZIP row HTML and the number
  of matched rows that showed each type. An empty list means there was no
  usable HTML evidence. Ambiguous headings and rows are marked.
- `apiTypes` records types and available option labels from `notion-rows.json`.
  The database's `notionApi` entry gives the source database ID and snapshot
  timestamp. API types are retained alongside the HTML observations. Field
  creation still uses the ZIP's evidence and values.

An export can leave out columns the database has, relations and formulas
among them. `columnsNotExported` in the plan report lists those it can tell, and
each is a `zip-column-not-exported` difference. It needs the snapshot of the
database's columns, or the page of a row that shows the column;
`databasesWithoutSchema` counts the databases with no snapshot. `enrich` does
not supply their values.

`values` in the configuration supplies relations, formulas and rollups that were
read from Notion separately. It is the absolute path of a folder with one JSON
file for each database, named by its ID; `notion-values.ts` has the format. It
can be a list of folders, where a later one replaces what it has again. A
row is matched by its ID, never by its title, and a column the export does have
keeps the values of the export. A relation becomes a relation column; a formula
or a rollup becomes text. A related row that is not in this import is left out,
and so is the text of a result that may name one; both are listed in
`relationsWithheld`. `addedFromNotion` in the plan report says how much was
added and when it was read, which can be later than the export. The files also
describe the other columns of their databases, so `rows` is not needed for that.
The values are part of the plan: use a new empty `output` to change them.

Properties seen only in row HTML or in the API snapshot also appear, with no
destination field ID when the export lacks that column. Keep the reports and
harvest files private. Use a new plan to collect this metadata from a
previously planned ZIP.

### Enrich one verified ZIP database

For existing browser imports, use the [browser supplementation flow](notion-browser-enrichment.md). It does not require the CLI checkpoint.

Run `verify` before enrichment. Where people have already worked in the
import, a strict `verify` stops at the first page they touched: the editor
rewrites a body the moment a page is opened, and a row typed into an imported
database is a child the import never made. Pass `--destination-in-use` there.
Nothing the import created may be gone and every other check still has to
pass; the pages whose body has moved on are listed in `editedBodies`, and the
nodes added since in `addedNodes`, in the checkpoint/output instead of ending
the run. The common
`migration-report.verify.json` also records `bodyVerification` and one
`body-comparison-mismatch` difference per page, plus one
`destination-node-added` per added node and `hierarchyVerification`; its
status is `incomplete` whenever a body differs or an added node is found.
Existing `--allow-edited-bodies` runs keep strict hierarchy verification.
This explicitly does not prove that changed bodies
retain all source text. Missing or invalid bodies still fail, even with the
flag; a valid empty body is a reportable edit. Imported nodes found under
the wrong parent also fail.

`verify` also compares the icon of every page, row and database. A strict run
stops at one that differs. With either flag it is listed in `editedIcons` and as
`icon-comparison-mismatch`. A server from before icons were part of its export
cannot be compared: the number of icons is then in `uncheckedIcons`, and the
status is `incomplete`. The bytes of an icon image are not compared. The icon of
a Callout is part of the body and is compared with it. Its image is uploaded
before the pages, as the icons of pages are, and a stopped `apply` goes on
without uploading it again.

Titles are handled the same way. A strict run stops at a page, row or database
that has been renamed. With either flag it is listed in `editedTitles`, with the
imported title and the current one, and as `title-comparison-mismatch`. Values
changed in an imported row, and columns changed in an imported database, still
stop the run with either flag.

Use a
Tsuzunowa API built from this branch, an
account that can edit the imported database, and a read-only
Notion integration connected to the original database. Use the same ZIP run
file and checkpoint. Add this top-level setting to the existing run file:

```json
{
  "enrichment": {
    "databaseId": "<imported Tsuzunowa database ID>",
    "dataSourceId": "<original Notion data source ID>"
  }
}
```

Set `NOTION_MIGRATION_TOKEN` alongside the Tsuzunowa login credentials in the
local environment. Preview the changes first:

```sh
node --env-file=/absolute/private/location/migration.env --import tsx scripts/notion-bulk/cli.ts enrich /absolute/private/location/run.json --dry-run
node --env-file=/absolute/private/location/migration.env --import tsx scripts/notion-bulk/cli.ts enrich /absolute/private/location/run.json
```

When a uniquely matched ZIP text column has no stored values, CLI enrichment
can add a separate typed column with the original Notion property name. It
renames the old column to `<name>(文字列変換)` while retaining its field ID,
type, position and all values, including an empty original column. For example,
`Stage` becomes the Select column and `Stage(文字列変換)` remains text.
Rename and creation commit together; text is never copied or reinterpreted.
Delayed offline text writes remain visible under the preserved field ID.

The checkpoint's original field ID, a current full field snapshot and current
permissions must agree. A matching preserved suffix is accepted on rerun;
arbitrary renames, occupied suffixes, existing native names or changed companion
definitions are held and reported. New saved views explicitly bind Board,
AND/OR filters, sorts and visible properties to the new field ID. Existing view
definitions retain their old field IDs and are not patched or overwritten.
A conflicting source is explicitly unbound instead of borrowing another native
column with the same name. Stable companion IDs prevent duplicates on rerun.

A Notion timeline becomes a timeline here, from its date column to its end
column, or to `<name>(終了)` when Notion keeps both in one date. Without a usable
date column it becomes a table and the report says so. Grouping by select,
status, multi-select or people is kept. A timeline grouped by a relation is
imported without its groups, and the report names the column. The report also
lists each timeline for which Notion returned no grouping. The timeline is
stored as a table with a `timeline` setting;
apps that do not know the setting show the table.

New API imports keep generated end-column names unique (for example,
`<name>(終了 2)` when the original source already has `<name>(終了)`). Source
properties and their values stay separate. ZIP enrichment only binds a
generated end column using its recorded checkpoint field IDs and unchanged
current definitions. A same-name manual column, an older checkpoint without
that mapping, or an edited field is not sufficient evidence. Review the
unverified-end difference and select the intended end field in timeline
settings. Such views can otherwise show a one-day bar; the stored end values
remain available in the database.

People follows the same naming rule when the ZIP has an identified text column.
Its original text may contain values; a separate Collaborator column uses the
original property name and the existing unique-member assignment rules. Existing
People-column conflicts are held. General nonempty, ambiguous or unverified
text columns are skipped; this does not add relation inference or conversion of
arbitrary text values. Reports include `field-type-original-text-preserved`,
`people-original-text-preserved`, `field-type-kept-text` and conflict reasons.
`typedFieldsAdded`/`typedFieldsWouldAdd` count non-People companions;
`fieldsAdded`/`wouldAdd` include all new columns, and
`textFieldsRenamed`/`textFieldsWouldRename` count preserved-column renames.
Older APIs without `supportsTextCompanions` skip the atomic rename/add step with
`companion-endpoint-unavailable`, retaining existing enrichment operations
that do not require it. Browser supplementation retains its existing naming
behavior; this CLI change does not rename browser-created columns.

The CLI requests record-usage metadata once per database and opts out during
field/view read-back. The endpoint keeps usage enabled by default for older
callers; `includeUsage=false` returns fields, views and capabilities without
that query. Migration 57 adds a partial index for records whose parent and
`databaseId` differ, so the conservative check can include malformed records
without scanning every record in the Workspace. Normal records use the
existing parent index. Building this index scans `nodes` and can block writes
during the transactional migration; allow an upgrade window for a large server.

The API reads only the selected database's metadata, rows and saved views,
plus user details for People values where needed. The ZIP's Notion row IDs
anchor assignments to existing records. People are matched to a unique active
member of the destination Workspace by trimmed, case-insensitive email. The
original ZIP column stays available as text and a Collaborator column holds
the matches. The command keeps existing assignments and reports conflicting
values, missing email, and unresolved matches. It does not invite members.

A database written inside a page carries no Notion ID in its archive path.
The plan records the ID the archive marks it with, so these databases can be
enriched too; Notion is asked to confirm that the data source belongs to that
database, and the run stops if it does not. Plans made before this was recorded
have no such ID: re-plan the archive to enrich one of those databases.

Supported saved table and board views are added to the existing database using
its field IDs and option IDs. The command reads back saved assignments and
views, and reuses their IDs if the run is repeated. The imported table, record
bodies and assets stay in place. Any unsupported filter, sort, grouping or
view type is listed in `migration-report.enrich.json`, along with ambiguous
identities and any write that could not be confirmed. The original ZIP
`verify` checks the pre-enrichment shape, so perform that verification before
adding fields or views. Enrichment has its own read-back report.

A file property keeps the names of its files as text. The files themselves are
attached at the end of the row's text, under the name of the property, unless
the text already shows them. `rowPropertyFiles` counts them.

Check the plan warnings for CSV rows without paired body pages. If the export
has no page for a row, `row-body-not-exported` in the report lists the row by
name under its database. Its values are imported, but its text is not.
`row-body-undecided` lists the rows whose page may be one of the pages the
export has, where nothing in the export says which. Its message gives the
number of those pages. They are kept apart from the rows.

A page of a row is also found by its values. Its title and every value it
lists have to fit the row. Rows that hold the very same values count as one,
because it makes no difference which of them a page is joined to. Where rows
with different values fit, none is chosen.

A page that finds no row stays a page. It is kept on a page made beside its
database, not among the other pages there.

- A template of the database goes under `templates`, on a page with the name
  of the database. The databases of one parent share one `templates` page,
  and a page of that name in the export is not touched. Text, attachments and
  subpages stay, and the values the template presets are a table above its
  text. Its metadata names its database in Notion
  (`notion.template.database`) and here (`import.template.database`), and
  `templates` in the report lists them.
- A CSV words some titles its own way: it makes an address of `notes.md`,
  writes a link as its address and leaves out the mention of a person. A page
  whose title differs only there is joined to a row when at least two other
  values agree, none speaks against it, and no other page or row fits.
- A page that holds the text of a row is added to the database as one more
  row when only the row is not known. This takes a reason of `several-rows`,
  `several-pages` or `no-row`, some content, and a row without a page whose
  values do not speak against it. The rows of the table stay as they are, so
  the database may hold that row twice. The checkbox
  `移行時に重複の可能性あり` is ticked on every added row, and only a database
  with such a row has it. Filter a view by it to find these rows and join them
  by hand. If the export has a column of that name, the checkbox has `(2)`
  after its name.
- Any other page goes on a page for those whose row could not be told.

A page counts as a template only if the `rows` file has the rows of its
database and does not list it, and every row has its page. The report
lists each as `row-page-kept-as-page` with the reason, and `rowPages` gives
the totals, also when they are zero: `keptAsPages`, and `rowsWithoutPage` for
the rows no page was joined to. `addedAsRows` counts the pages added as rows,
in all and for each database, and each is listed as `row-page-added-as-row`.
`notAddedAsRows` counts those that were left as pages because they are empty or
because no row without a page could be theirs. Check both before `apply`. `verify` compares
the server with the plan, so it cannot find a page that the plan misplaced.

| Reason            | Meaning                                                                     |
| ----------------- | --------------------------------------------------------------------------- |
| `template`        | Notion does not list the page as a row, and every row already has its page. |
| `likely-template` | Only one of the two is so, or the rows Notion has are not known.            |
| `no-values`       | The export gives the page no values, and no row is left that it could be.   |
| `several-rows`    | Rows with different values fit the page.                                    |
| `several-pages`   | More pages fit a row than there are rows like it.                           |
| `no-row`          | No row has the title and values of the page.                                |
| `no-table`        | The export has no table for the page.                                       |

A row that Notion lists and the CSV leaves out is made from its page.
`addedFromPages` counts these. A body can be
paired through the database's export folder, a body reference in the row, or a
matching link in the database's companion HTML table. If the same row appears
in multiple HTML tables, the planner collects every occurrence first. An exact
Notion row ID and an HTML table identifier can establish a single owning CSV.
The planner then looks for an explicit body reference or a unique CSV row with
matching exported values in the owning view. Confirmed bodies are imported
once. Where an embedded table's rows and columns can be matched to one
source database, the importer uses that database's fields and records. A
projected table gets a saved view with the exported column order and
visibility, row order, and, for a subset, the exported record selection. The
selection preserves the rows in the ZIP and does not reconstruct the original
Notion filter. If a view cannot be reconstructed safely, its rows are kept as
a separate table and matched rows link to the original records. The plan
report identifies known fallback reasons against the embedded table paths.
An embedded database that showed no rows becomes a view only if its own ID
proves which database it is. Otherwise its headings are kept, and
`emptyDatabaseViews` names it and the databases it may have shown.

An export of a whole workspace does not write the rows of an embedded database
into the page. It writes the name, a link to the database's file, and the
columns its filters and sorts use. The planner finds the database by the Notion
ID in the link, because the linked HTML file is often not in the export while
the CSV with the same ID is. No database is copied:

- A Notion database written inside a page has the ID of its block. Such a block
  is shown as the database itself. If it is on one page only, that page also
  becomes the parent of a database that an exact folder path does not place.
- Any other block is a linked view. It is shown as a view of the database and
  is never used to decide where the database belongs.
- A sort is restored when the exported rows establish the column's type as
  text, number, checkbox or date, or when it sorts by name. Other sorts are
  reported as `linked-db-sorts`. This includes dates kept as text, options,
  people, and columns whose type the export does not show.
- The export leaves filter conditions empty. The view shows every row, and
  `linked-db-filters` names the filtered columns.
- If the database is not in the export, or its ID is not unique, the link and
  its settings stay on the page as exported. The report records
  `linked-db-source-missing` or `linked-db-source-ambiguous`. A block with an
  unknown structure is also kept, as `linked-db-embed-unread`.

`databaseEmbeds` in the plan summary counts these blocks.

If a Notion export omits trailing IDs from directory names, the planner
checks the immediate directory against unambiguous sibling filenames.
An exact folder path takes priority over a name inferred by stripping a
Notion ID. Conflicts between candidates at the same priority are held for
review under **Notion — Parent unresolved** and listed by path as
`folder-parent-ambiguous` if still unresolved.
Explicit links and existing assignments take priority over the ID-less
fallback. A CSV folder can
supply a missing association only when both the row name and the body are
unique in that directory. Review these inferred matches before importing.

An owning view can hide or reorder columns. The planner compares shared
columns by header and requires a unique CSV row with a matching title.
When no shared non-title field is populated, a single sighting must also
have a matching row ID, a direct title link and an independent match in
the ID-less CSV folder. A conflicting visible value still prevents this
match. The planner compares line breaks, checkbox states, selected
labels and local relation IDs without changing exported field values.
An explicitly empty cell can help identify a row. Omitted cells and
unresolved merged-cell layouts provide no positional evidence. Rows with
the same title and incomplete CSV values still block ambiguous matches.
Hidden columns cannot break ties. A link in a related column is not the
title link of a reordered owning view. These checks run locally without
Notion credentials.

Review `row-body-owner-unconfirmed` and `row-body-csv-row-unconfirmed` in
`migration-report.plan.json`. The first identifies a body with unclear
ownership. The second includes the owning database path in `setting` so you
can check the CSV row. Both leave the original body available as a page and
preserve the separate data rows. Use a fresh `output` directory to test the
new assignment rules, since a saved plan keeps its original assignments.

A row page that no database claims has no fields to hold its properties.
Both ZIP importers write their names and values as a table above its text
and add a warning with the number of pages. Empty properties are left out.
A page that becomes a record gets no such table, so a new plan that finds
its database shows each value once.

A saved checkpoint keeps its original body; reapplying it does not add another
property table. The separate, explicit row-body repair copies the preserved
page body as shown in its preview, including this table. It does not infer that
a table is disposable or convert it back into record fields. Check those values
against the destination fields before approving the repair. Repeating the same
repair uses its existing copy IDs; editing a previous copy blocks replacement.

An embedded table becomes a database of its own when its row pages belong to
it and no other database holds the same rows. Sharing a name or columns with
another database is not enough to treat it as a view of that database.

Default archive limits are 100,000 entries and 100 GiB of expanded data
(including wrapper parts). [Large split exports](#import-a-large-export-that-notion-split-into-bundles)
usually need higher values. The maximum nesting of ZIP-only envelopes is
three, and individual HTML/CSV entries are limited to 16 MiB. Body write
requests are capped at 8 MiB, and large documents use multiple requests. Use
`maxEntries`, `maxExpandedBytes`, or `maxFileBytes` in the run JSON to
match your environment. `maxFileBytes` skips and reports larger attachments
instead of stopping the plan. The archive-level limits do not override workspace or
proxy upload limits.

Licensed under [Apache 2.0](../LICENSE).
