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
