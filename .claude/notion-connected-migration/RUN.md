# Move a Notion page tree to Tsuzunowa

| Route                                                  | Source and body data                                                                                                                                                                                         |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/notion-to-tsuzunowa-api`                             | Uses a read-only Notion connection to move a page tree or a database, including records and supported view settings. The runner processes content locally and returns counts and difference codes to the agent. |
| `/notion-to-tsuzunowa-plugin`                          | Uses the agent's authorized Notion MCP connection. Fetched content enters the agent's context. A complete structured database capture can use the same view converter.                                        |
| [HTML ZIP skill](../skills/notion-to-tsuzunowa/RUN.md) | Moves pages, database rows and attachments from a ZIP. A current Tsuzunowa build keeps the exported table's row and column order.                                                                            |

The two connected variants write through Tsuzunowa Bridge. The imported copy uses the destination's Tsuzunowa permissions. Open the destination's sharing settings in Tsuzunowa and review who can read it before applying a migration.

## Set up Tsuzunowa

1. Install Node.js 22 or later. Open a Tsuzunowa checkout in Claude Code, Codex, or Antigravity. Claude Code uses `.claude/skills/`; Codex and Antigravity use `.agents/skills/`. Run `npm ci --prefix .claude/notion-connected-migration` from the checkout root. If using an older standalone Claude Code skill ZIP, extract it at that project's root.
2. Follow the [Tsuzunowa Bridge guide](https://github.com/hogawish/tsuzunowa-bridge) to connect a Tsuzunowa account. Database migration and the optional Workspace ledger require a Bridge build with `GET /v1/migration/capabilities` returning `database_nodes: 1`. Bridge `v0.1.0-alpha.1` supports the page-only flow. Select the destination Workspace in Bridge Admin and choose an editable Space or page. Use a disposable destination for the first run.
3. Put the Bridge key in `TSUZUNOWA_MIGRATION_BRIDGE_KEY` in your shell or a local environment file outside the repository. In Bridge REST, `/v1/health` identifies the Bridge account and `/v1/workspaces` provides the Workspace and user IDs. Use the node ID from the destination link.
4. Save the run configuration outside the repository. Set `output` to a private directory for this run. It contains page bodies under `pages/` and a receipt with source URLs, destination URLs and difference reasons. The plugin capture also holds page bodies.

When packaging the two connected skills, include `packages/notion-migration/src/database-engine.mjs`, `packages/notion-migration/src/notion-api.mjs`, `packages/notion-migration/src/toggle-markdown.mjs`, and `packages/notion-migration/src/callout.mjs` at their repository-relative paths. The legacy adapter uses the skill's own installed fractional-indexing dependency. Also include their shared report writer
at `.claude/skills/notion-to-tsuzunowa/migration-report.mjs`.

New plans convert supported Callouts to Containers, including owned child
blocks and native page/database references. Emoji and named colors are supported;
unsupported decoration and unavailable attachment bytes remain differences.
See [Callout migration](../../docs/notion-callout-migration.md) for the limits and
the preservation of completed older plans.

```json
{
  "source": "https://www.notion.so/Project-0123456789abcdef0123456789abcdef",
  "output": "/absolute/path/to/migration-run",
  "target": {
    "bridgeUrl": "http://127.0.0.1:8786",
    "webUrl": "http://localhost:4000",
    "bridgeAccountId": "<acc_… from Bridge health>",
    "workspaceId": "<destination workspace ID>",
    "userId": "<workspace user ID>",
    "parentId": "<destination Space or page ID>"
  }
}
```

## Via Notion API

1. In [Notion's connections dashboard](https://www.notion.so/my-integrations), create an internal connection for the selected Notion Workspace. Enable **Read content**. Ask the Workspace owner to set up the connection if your role cannot create it.
2. On the Notion root page use **••• → Connections → Add connection** and select that connection. The preview only follows actual child pages it can read. A URL pointing elsewhere does not expand the import scope.
3. Put the connection's internal token in `NOTION_MIGRATION_TOKEN` in the local environment. Keep the token out of agent prompts, the run JSON, and version control.
4. Invoke the `notion-to-tsuzunowa-api` skill with the run configuration path, or run the API plan command below. Pagination and Notion's `Retry-After` response are handled by the local script. A successful source snapshot is reused when resuming the same plan.

The API path keeps column order and supported blocks within each column. The destination uses equal widths and reports custom widths as a difference.

For a database URL, set `"sourceType": "database"` in the run configuration. From a page, the runner follows owned child databases, including databases nested in toggles, callouts and original synced blocks. It places these databases under the corresponding Tsuzunowa page and records unsupported block formatting. It uses a read-only query for the complete first data source and fetches each record body. A linked database with a different data-source owner becomes a Notion link and is recorded as `linked-database`. Ordinary links and synced-block references leave their source targets out of scope. If a database has additional data sources, the ledger records each skipped view and why.

If Notion returns an empty `data_sources` list for a child database, planning continues. The parent retains a link to the original database. The summary reports the number under `unavailableDatabases`, and the list of the same name in `output/plan.json` shows the database, its containing page or block, and the reason. These databases have no destination in the migration ledger. If the selected root is itself a database with no data source, planning stops so you can check the original database and its migration connection.

[Notion connection setup](https://developers.notion.com/guides/notion-api/quick-start) · [Notion request limits](https://developers.notion.com/reference/request-limits) · [Notion view settings](https://developers.notion.com/guides/data-apis/working-with-views)

If you use a local environment file, set `NOTION_MIGRATION_TOKEN` and `TSUZUNOWA_MIGRATION_BRIDGE_KEY` as separate `NAME=value` lines. Use the actual token and key only in that local file. The API plan uses the Notion token. Apply and verify use the Bridge key.

## Via Notion plugin

Set up the [official Notion MCP connection](https://developers.notion.com/guides/mcp/get-started-with-mcp) in your agent and authorize the intended Notion Workspace. Claude Code can use the official Notion plugin. Codex and Antigravity can use their respective MCP connection settings. The available tools must support fetching pages; database capture also requires the relevant structured data and complete row queries. Invoke the `notion-to-tsuzunowa-plugin` skill with the run configuration path. If required data is unavailable, record the limitation or use the read-only API route.

The skill writes a local snapshot with one entry per fetched page. `children` contains actual subpages only, with a separate snapshot entry for each. Put the contents of the fetch result's `<content>` element in `markdown`. Keep ordinary links, native child tags, and column groups as returned. Mark a truncated fetch with `"incomplete": true` so the plan stops. Add short reason codes for unsupported material, such as `database-unavailable` or `file`. Remove temporary file URLs and keep attachment captions as text.

```json
{
  "pages": [
    {
      "url": "https://www.notion.so/Project-0123456789abcdef0123456789abcdef",
      "title": "Project",
      "markdown": "See the [brief](https://www.notion.so/Brief-fedcba9876543210fedcba9876543210).",
      "children": [
        "https://www.notion.so/Brief-fedcba9876543210fedcba9876543210"
      ],
      "differences": []
    },
    {
      "url": "https://www.notion.so/Brief-fedcba9876543210fedcba9876543210",
      "title": "Brief",
      "markdown": "This is the project brief.",
      "children": [],
      "differences": []
    }
  ]
}
```

For resumable capture, set `snapshotDirectory` in the run configuration to a private absolute directory. Save each page as its own JSON file named with the lowercase, unhyphenated Notion page ID, such as `0123456789abcdef0123456789abcdef.json`. Each file has one page object from the example rather than the outer `pages` array. Save each completed fetch immediately. Run `status` for the next missing or incomplete page. It returns `nextSource.id` and `nextSource.url` without reading Notion or putting already saved page bodies into the conversation.

For an existing combined snapshot, set `snapshot` to that file's absolute path. Use one snapshot setting per run. When capture is complete, run `plan-plugin` in place of `plan-api`.

### Optional structured database capture

For an owned child database, fetch the database, its `collection://` data source, and each saved `view://` URL. Query unfiltered rows with `mode: "rows"`. Fetch each row as a page for its full body. Keep the results as returned. Put the database `url`, `title`, and `mcp` object in the parent page's `databases` array:

- `mcp.dataSource` is the JSON inside `<data-source-state>`, including the schema and collection URL.
- `mcp.views` is an array of `{ "url": "view://…", "state": { … } }` objects. Use the full JSON from each fetched `<view>`.
- `mcp.rows` is the complete rows result with `results` and `has_more: false`. `mcp.recordMarkdown` maps each exact row URL to the fetched page's Markdown content.

The runner also accepts the structured capture format with `properties` in the data-source API shape, `views` as Notion [View objects](https://developers.notion.com/reference/view), and `records` as `{ "url": "…", "title": "…", "properties": {}, "markdown": "…" }` objects. Use matching property and option IDs across those objects.

An empty `views` array creates a default table and records that view settings were unavailable. If your tools return only a partial record list, omit that database from `databases` and add `database-unavailable` to the page's differences. The API route works directly with Notion's structured endpoints and is the preferred path for databases.

## Database fidelity and ledger

- Basic typed fields include text, number, checkbox, select, status, multi-select, date, URL, email and phone. Statuses become select options. Dates with a time or range keep the start date and record the loss. Record bodies follow the same text and link rules as pages.
- Table and board views keep supported filters, property sort priority and displayable columns. A board can group by select, status option, or multi-select. Table grouping, board subgroups, and group ordering or visibility that differs from the property options are recorded as differences. A status group becomes columns for the individual status options.
- If a filter expression cannot be represented, the destination view opens without that expression. Unavailable sort criteria, other view types and unsupported field types are recorded. Review the difference codes before applying.
- Planning and read-back save the [local migration reports](../../docs/notion-migration-report.md) in the same format as the ZIP runners. Verification also writes `migration-ledger.json` with source and destination URLs, fidelity, and the affected view and setting where available. Optionally set `target.ledgerParentId` to a separate Tsuzunowa page to save a Workspace ledger with an **移行履歴** view and a **再移行候補** view. The run confirms its identity and server persistence too.

## Preview, apply, and verify

Run the commands from the checkout. Omit `--env-file` when the shell already has the credentials.

```sh
node --env-file=/absolute/path/to/migration.env .claude/notion-connected-migration/run.mjs plan-api /absolute/path/to/run.json
node --env-file=/absolute/path/to/migration.env .claude/notion-connected-migration/run.mjs check-target /absolute/path/to/run.json
node --env-file=/absolute/path/to/migration.env .claude/notion-connected-migration/run.mjs apply /absolute/path/to/run.json
node --env-file=/absolute/path/to/migration.env .claude/notion-connected-migration/run.mjs verify /absolute/path/to/run.json
node .claude/notion-connected-migration/run.mjs status /absolute/path/to/run.json
```

Review the destination and its readers, counts and content differences before applying. `check-target` checks the account, active Workspace and parent using Bridge. Review the readers separately in the destination's sharing settings. `apply` repeats the Bridge checks before writing. When you accept the differences, add `--allow-differences` to `apply`. Check the returned root link and read-back count.

## Check progress and resume

`status` works without credentials. It reports known and fetched source pages, created destinations, saved pages confirmed by a server revision, and pages checked by the most recent explicit `verify` run. During collection, there can be more descendants to discover. `totalKnown` becomes true when the selected source tree has been collected. Verification compares saved text, supported formatting and link destinations against the plan. Review the page in Tsuzunowa for visual differences.

`insideLinks` counts links to Notion pages in the migration. `outsideLinks` counts links to other Notion pages. Supported links to other websites keep their original URLs and sit outside these counts.

If a Notion API token expires, update it locally and rerun `plan-api` with the same configuration and output directory. It reuses completed page snapshots. If a plugin session ends, use the same `snapshotDirectory` and ask the next session to resume from `status`. Run `apply` again to continue an interrupted write. A new `verify` rechecks the tree from the start.

If you changed Notion access after a plan completed, use a new output directory to preview the source again. A completed plan keeps the original snapshot.

For a rejected create (`401` or `403`), resolve the credential or access problem, then rerun `apply` with the same output directory. After a lost response, the script looks for the temporary page name in the destination. If the result is ambiguous, inspect the destination before retrying or starting a new import. A leftover lock file contains the process ID. Remove it only after the migration process has ended.

This preview handles page trees, selected database contents, basic text and headings, and links to imported items. Heading anchors open at page level. Outside links retain the Notion URL. Uploaded attachments, formulas, relations, special layouts and Notion permissions are outside the conversion scope. The database acceptance used a synthetic dataset. Start with a small tree to evaluate fidelity, request rates and, for the plugin path, context use before a large migration.

## Clean up local files

After verification, keep the run directory for as long as you need to resume or audit. When finished, delete the run directory and the plugin capture directory or snapshot through your file manager. The run directory includes source content, routing IDs and progress. Deleting it removes the resume records. Remove test credentials from the separately configured local environment file when you finish using them.

Licensed under [Apache 2.0](../../LICENSE).
