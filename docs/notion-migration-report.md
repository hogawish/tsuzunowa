# Read a Notion migration report

The large ZIP CLI, HTML ZIP skill, Notion API skill, and Notion Plugin skill
save the same versioned JSON format in the run's local output directory.
Read `migration-report.plan.json` after planning and
`migration-report.verify.json` after read-back. The two files let you compare
what was expected with what was checked.
The bulk CLI also writes `migration-report.apply.json` after apply/resume.
Its `applied` or `paused` status describes transfer progress, not readback.
The [one-way sync preview](notion-bulk-zip.md#sync-one-verified-database-from-notion)
uses `migration-report.sync.json` for each batch's counts and conflicts.

`schemaVersion` is `1`. The report identifies the source method in `mode`,
the executable in `runner`, and the step in `phase`.
`status` describes the check. A report marked `verified` can still contain
known conversion differences, such as unavailable Notion views.
`integrity.verified` is false if ZIP checks were reused or source completeness
cannot be established. When `integrity.skipped` is present, it counts checks
accepted from the
[shared ZIP cache](notion-bulk-zip.md#reuse-the-checks-made-on-an-unchanged-zip)
instead, by kind. Such a preview must pass strict ZIP checks before apply.
For numbered exports, `integrity.archiveChecksVerified` separately records
the ZIP byte checks and `integrity.sourceComplete: false` retains the source
uncertainty. Missing-part opt-in does not turn this into a verified full export.
`counts.pages` excludes a synthetic import container. The API and Plugin
reports omit the attachment count because those routes do not migrate
attachments.

`differenceCounts` groups the reported differences by code.
`differences` includes the source and destination where the runner could
identify them. It uses a ZIP-relative path for an archive item and a URL or
ID for a Notion item. A plan may report an aggregate count if only a summary
is available. A verification report can add per-item and per-view details.
A general ZIP warning can apply to the whole run.
For an export Notion split into numbered parts, `source.splitExports` lists
the part numbers found in each ZIP. `export-parts-missing` names absent
numbers, `export-files-repeated` counts copies of a file that several parts
hold, and `export-last-part-unconfirmed` is a reminder that the ZIPs do
not state how many parts exist.
Even a lone `ExportBlock-...-Part-1.zip` leaves the final part unconfirmed.
Apply and verification keep `source.sourceComplete: false` and status
`incomplete` for numbered exports, even when every planned destination item
passes readback. Older single or multi-ZIP checkpoints can also report
`export-legacy-layout-unchecked` or `export-legacy-separated`; neither a
destination count nor successful file hashing repairs an older separated plan.
`export-files-repeated` counts copies verified by streamed SHA-256 at the same
path in distinct parts of one export. `export-attachment-unassigned` counts
uploads without a supported destination reference, including unreferenced
uploads and unsupported file-property references. They remain in the original
ZIP; the importer assigns no guessed owner and does not treat them as pages.
For an unchecked legacy inventory, running apply with the original inputs
checks their fingerprints and archive inventory. Completed runs send no new
mutations. The next verify can confirm an ordinary ZIP, while numbered exports
retain the unresolved final-part difference. A destination binding is retained
as evidence of an attempted apply even if its last response was lost before
any acknowledgment was saved.
Without the original ZIPs, legacy readback remains available, but source
inventory stays unconfirmed; this is distinct from a failed destination check.
For ZIP row bodies, `row-body-owner-unconfirmed` identifies a body with
unclear ownership. `row-body-csv-row-unconfirmed` identifies a known owning
database whose CSV row still needs review. In that case `setting` contains
the database's archive-relative path.
For ZIP hierarchy, `parent-unresolved` lists each page or database placed
under **Notion — Parent unresolved**. The same item also appears as
`folder-parent-ambiguous` if more than one archive item could own its folder.

The browser ZIP preview offers **Download migration preview report**. Its
`linkedDatabaseViews` count shows how many embedded tables will reuse a source
database. A table must show all its source rows exactly once and use the same
columns in the same order. Other identified views are copied as exported.
The report locates those tables by page path and table number and records
`linked-db-row-owners`, `linked-db-row-coverage`, or `linked-db-columns`.

A workspace export only refers to its embedded databases. Both ZIP importers
show those as the database or a view of it. For each page, `setting` holds the
name of the embedded database and the columns concerned.
`linked-db-filters` and `linked-db-sorts` list settings that were not restored.
`linked-db-source-missing`, `linked-db-source-ambiguous`, and
`linked-db-embed-unread` list blocks that keep the exported link.
Nonempty filter conditions or unknown descendant content are also kept as
`linked-db-embed-unread`. Only the known empty-condition export shape becomes
an unfiltered database reference. `linked-db-parent-conflict` preserves the
existing parent when an embedded home disagrees with it or with another home;
the block is shown as a view rather than moving the database.

## Inspect a Linked DB repair candidate

Use the original run configuration and checkpoint. Plan the same ZIP again
with the current importer in a separate output directory. Copy the original
configuration, keep its original `output`, and add this setting:

```json
{
  "repairPreview": {
    "proposedOutput": "/absolute/path/to/new-plan",
    "tablePath": "Project.html#inline-db-0"
  }
}
```

Use the archive-relative page path and zero-based table number. If the
original report only shows a general ZIP warning, omit `tablePath` to list
tables that have a copy in the original checkpoint and a projected view in
the new plan. Set `tablePath` to one entry to inspect the proposed repair.

```sh
npm run notion:bulk -w scripts -- repair-preview /absolute/path/to/repair.json
```

The command reads both checkpoints and checks the ZIP fingerprint and target.
For a projected table it returns a candidate with the original page, block,
copy and source database IDs, followed by the visible columns and their order
and the exported row order. The row selection is the ZIP snapshot. The result
uses the IDs from the original run. If either mapping is ambiguous or the
original page was left incomplete, the command stops.

Set the usual bulk migration credentials and use the same configuration
to preview the selected block against the current Tsuzunowa server:

```sh
npm run notion:bulk -w scripts -- repair-prepare /absolute/path/to/repair.json
```

Review the page, block, source database, displayed fields, row order and
revision. The signed-in account needs edit access to the page and source
database. The preview returns an `approval` digest for that exact state.
Copy it into the apply command:

```sh
npm run notion:bulk -w scripts -- repair-apply /absolute/path/to/repair.json --approve=APPROVAL_DIGEST
```

At apply time the server checks permissions and the preview state again.
It saves the reference view and updates the selected page block together.
The old copy, its rows and attachments, and other blocks are preserved.
If the page, source fields or selected records changed, prepare another
preview. The selection stays fixed to the exported row IDs. It does not
infer a Notion filter. The view uses the source database's current typed fields.

After apply the command reads the repair back and saves
`migration-report.repair-<viewId>.json` beside the original checkpoint.
Retry a lost response with the same approval. Once the repair is saved,
the command reports `already-applied` and returns the same view ID.

## Repair detached row bodies, parent placement, or column types

Keep the original ZIP, target, and output directory. Add one of the
following `repairPreview` objects to the original run configuration.

- **Detached row body.** Start with
  `{"kind":"row-body","sourcePath":"Detached row.html"}`.
  Use a path from `row-body-owner-unconfirmed` or
  `row-body-csv-row-unconfirmed`. `repair-preview` lists same-title records
  from the checkpoint to help with review. Check the source identity and
  set `recordPath` to the chosen record's exact checkpoint path. The runner
  requires an explicit choice even when there is only one result. If the
  report identifies the original database, the selected record must belong
  to it. For a record that already contains text, review both bodies before
  selecting `"mode":"append"`. The independent source page stays in place.
  Attachments and embedded nodes appear as links to the original blocks,
  governed by their existing access rules.
- **Unresolved parent.** Use
  `{"kind":"parent","nodePath":"Detached.html","parentPath":"Project.html"}`.
  Choose the item from the `parent-unresolved` entries and give an exact
  checkpoint path for the parent. Use `"parentPath":"."` for the original
  import destination. The preview includes the old and proposed ancestry
  and the number of items in the subtree. A move is limited to the same
  Space and preserves the inherited access boundary. A cycle, changed
  parent, or changed access boundary blocks the repair. If a child was
  added after preview, prepare a new preview to review the expanded subtree.
- **Typed column.** Use
  `{"kind":"column","databasePath":"Tasks.csv","fieldName":"Status","fieldType":"select","recordPaths":["Tasks.csv#row-0"]}`.
  Use the exact database, field name, and record paths from the original
  checkpoint. Omit `recordPaths` and run `repair-preview` to list them.
  Pass the result's `nextAfterRecordPath` as `afterRecordPath` to continue
  listing. Select up to 200 records per operation. To repair another batch,
  select the next set of paths with the same source
  column and type. The second column retains its identity. For
  `multi_select`, explicitly specify `multiSelectFormat` as `json` (an array
  of strings) or `comma-separated` (unquoted labels).
  `date` accepts ISO dates and date-times with explicit offsets. The native
  date picker displays the UTC calendar day.
  Review the proposed values and the reasons for skipped rows. The native
  companion column leaves the original text and system timestamps intact.
  An existing, different value in the companion column is preserved.

For a detached row body or a parent that the original import did not report,
add `proposedOutput` with the output directory of a later plan of the same
ZIP. The repair is accepted when that plan made the page a row of the same
database, or placed the item under the same parent.

[Checking one page](notion-page-check.md) finds these paths from the address
of a page and writes the `repairPreview` settings.

Use the same three commands as the Linked DB repair:

```sh
npm run notion:bulk -w scripts -- repair-preview /absolute/path/to/repair.json
npm run notion:bulk -w scripts -- repair-prepare /absolute/path/to/repair.json
npm run notion:bulk -w scripts -- repair-apply /absolute/path/to/repair.json --approve=APPROVAL_DIGEST
```

The first command reads the original checkpoint. The live preview reads the
current content and returns approval only when the repair is ready. If the
content or permissions change before apply, prepare a fresh preview. The CLI
reads back the saved state after apply and records item-level outcomes in
`migration-report.repair-<operationId>.json`. Retry a lost response with the
same configuration and digest. A completed repair returns
`already-applied` without writing again. Keep preview output and reports
private. They can contain names, column values or full row bodies.

Read the summary first, then filter the details by the code you want to
investigate.

```sh
jq 'del(.differences)' migration-report.verify.json
jq '.differences[] | select(.code == "database-source-unavailable")' migration-report.verify.json
```

The files contain migration metadata such as archive paths and page URLs.
Keep them in the run's private output directory. The checkpoint, existing
receipts, and optional Tsuzunowa ledger remain available for resuming and for
more detailed inspection.
