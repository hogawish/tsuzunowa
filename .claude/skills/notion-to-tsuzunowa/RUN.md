# Move a Notion page to Tsuzunowa

Use the `notion-to-tsuzunowa` skill to import a Notion HTML ZIP, check what arrived, and optionally record the differences in Tsuzunowa. The same commands work in a terminal. The skill uses the running Tsuzunowa Web app's **Import from Notion** dialog and its existing permissions.

## Install the skill

Open a Tsuzunowa checkout in your agent. Claude Code discovers `.claude/skills/notion-to-tsuzunowa/SKILL.md`; Codex and Antigravity discover `.agents/skills/notion-to-tsuzunowa/SKILL.md`. Keep the checkout intact so the skill can access the shared runner. If you downloaded an older standalone Claude Code skill ZIP, extract it at the root of the Claude Code project.

The skill is a preview. The import and verification commands were tested with the published [Tsuzunowa `v0.2.0-alpha.3`](https://github.com/hogawish/tsuzunowa/releases/tag/v0.2.0-alpha.3) Web and API containers. Use the [self-hosted setup](https://github.com/hogawish/tsuzunowa#try-the-alpha) to start them if you need a destination.

## Before you start

1. In Notion, open the page's **••• → Export** menu. Choose **HTML** and turn on **Include subpages** for the whole tree. Keep the ZIP intact.
2. In Tsuzunowa, choose a saved destination page you can edit. Start with a disposable page for your first run. If you want a migration ledger, create and save a separate page to hold it.
3. Use Node.js 22 or later. In `.claude/skills/notion-to-tsuzunowa`, run `npm ci`. The default browser is Microsoft Edge on Windows. On other platforms, install Chromium with `npx playwright install chromium`. Set `NOTION_MIGRATION_BROWSER` to a Playwright channel to choose a different browser.
4. Set `NOTION_MIGRATION_EMAIL` and `NOTION_MIGRATION_PASSWORD` in the shell that will run the commands. Use the Tsuzunowa sign-in for the destination. Keep these values in your local credential source and out of agent prompts and files.

## Create a run configuration

Save a JSON file outside the repository. Use absolute paths for the ZIP and output directory. In a Tsuzunowa page link, the first path segment is the workspace ID and the last is the page ID. Use the Web and API addresses from your own deployment. This example uses the ports in the self-hosted Docker guide.

```json
{
  "web": "http://localhost:4000",
  "apiConfig": "http://localhost:3000/config",
  "workspaceId": "<workspace ID>",
  "parentId": "<destination page ID>",
  "zip": "/absolute/path/to/notion-export.zip",
  "output": "/absolute/path/to/migration-output"
}
```

You can also add:

| Key | Use |
| --- | --- |
| `ledgerParentId` | Page ID of a separate Tsuzunowa page where the skill can create or reuse the ledger. |
| `visual` | For example, `{"sourcePath":"Parent.html","targetName":"Parent"}`. Pick one HTML file in the ZIP and its unique imported page title. |
| `userId` | Pin a specific workspace user ID. By default the skill identifies the signed-in user in the selected workspace and binds the plan to that identity. |

## Import and verify

Select `notion-to-tsuzunowa` in your agent, or run these commands from the runner directory `.claude/skills/notion-to-tsuzunowa`:

```sh
node run.mjs plan /absolute/path/to/migration.json
node run.mjs apply /absolute/path/to/migration.json
node run.mjs verify /absolute/path/to/migration.json
```

| Step | What to check |
| --- | --- |
| `plan` | Check the destination link, page and database counts, attachments, and unresolved source links before importing. |
| `apply` | Use the same ZIP, account, target, and output directory. The command creates a new page tree and waits for server read-back. |
| `verify` | Confirm counts and internal links from a fresh signed-in browser session. The result includes links to the import and, if configured, the ledger. With `visual`, open the side-by-side `comparison.png` for the selected page. |

Each output directory is for one import attempt. The local receipt preserves the new root and the state of the attempt. If a run was interrupted or reports `awaiting-server` or `partial`, check the destination and run `verify` when the receipt has a root ID. Starting another import into a new output directory can create another copy.

The script handles the ZIP and detailed receipts locally. Give the agent compact summaries and the comparison image when layout matters.

The output directory also gets `migration-report.plan.json` and
`migration-report.verify.json` in the same format as the large ZIP, API, and
Plugin runners. Read `differenceCounts` first, then filter `differences`
by code or ZIP path.

## Use the migration ledger

With `ledgerParentId` set, **Notion移行台帳** gets one row for each matched ordinary HTML page. The row includes the original Notion URL where available, the destination link, an automated status, and difference reasons. The temporary or existing destination pages keep their usual appearance. The skill also records the server build, skill fingerprint, and first saved body hash in the ledger.

Open **再移行候補** and use **差分理由** to filter on an improvement, such as columns or callouts. `verify` can read existing ledger rows back without creating duplicates or replacing a manual assessment. Use a new import and review the comparison before replacing an edited destination.

## What to expect

Internal page links with a matching page in the ZIP are retargeted to the imported page, including links from subpages and back-links. The report lists links that lack a destination in the ZIP. A heading link opens the destination page at page level.

The import supports page hierarchies, databases, rows, and referenced attachments. CSV fields initially import as text. A Tsuzunowa build with view-order import keeps the row and column order of the exported CSV or HTML table in the default view. The original saved filters, sort rules, and board grouping need structured metadata from the [Notion API route](../../notion-connected-migration/RUN.md). The ledger flags imported databases as **DBビューの再設定が必要**.

HTML exports with column groups keep their column order in versions that support columns. Imported columns use equal widths. Callouts, embeds, formulas, relations, original permissions, comments, and edit history can differ or require manual work. The ledger's **自動検査OK** status reports that the automated checks passed for that page. For layout, inspect the optional screenshot.

The skill and first-party scripts are licensed under [Apache 2.0](LICENSE). The importer retains its existing Tsuzunowa notices. Dependencies and the content you migrate retain their own terms.
