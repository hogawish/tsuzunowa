# Read a Notion migration report

The large ZIP CLI, HTML ZIP skill, Notion API skill, and Notion Plugin skill
save the same versioned JSON format in the run's local output directory.
Read `migration-report.plan.json` after planning and
`migration-report.verify.json` after read-back. The two files let you compare
what was expected with what was checked.
The [one-way sync preview](notion-bulk-zip.md#sync-one-verified-database-from-notion)
uses `migration-report.sync.json` for each batch's counts and conflicts.

`schemaVersion` is `1`. The report identifies the source method in `mode`,
the executable in `runner`, and the step in `phase`.
`status` describes the check. A report marked `verified` can still contain
known conversion differences, such as unavailable Notion views.
`counts.pages` excludes a synthetic import container. The API and Plugin
reports omit the attachment count because those routes do not migrate
attachments.

`differenceCounts` groups the reported differences by code.
`differences` includes the source and destination where the runner could
identify them. It uses a ZIP-relative path for an archive item and a URL or
ID for a Notion item. A plan may report an aggregate count if only a summary
is available. A verification report can add per-item and per-view details.
A general ZIP warning can apply to the whole run.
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
