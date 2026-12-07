# Notion to Tsuzunowa

Open Claude Code at the repository root and enter `/notion-to-tsuzunowa`. Run the shell commands below from this skill directory. Install its pinned dependencies with `npm ci`. Use Microsoft Edge on Windows or install Chromium with `npx playwright install chromium`. Set `NOTION_MIGRATION_BROWSER` to a Playwright channel if needed.

Export a Notion page as HTML with subpages and attachments. Use the ZIP as downloaded. Start with a staging page that the migration account can edit. Pass account credentials as `NOTION_MIGRATION_EMAIL` and `NOTION_MIGRATION_PASSWORD` from an approved local source. Keep values out of prompts, command arguments, configuration files and reports.

Save a local JSON config with absolute paths for `zip` and `output`, then invoke the same config for all three commands.

```json
{
  "web": "http://localhost:19610",
  "apiConfig": "http://localhost:19611/config",
  "workspaceId": "<workspace ID>",
  "parentId": "<destination page ID>",
  "userId": "<migration account's workspace user ID>",
  "zip": "<absolute ZIP path>",
  "output": "<absolute path to a directory for this run>",
  "ledgerParentId": "<optional separate Tsuzunowa page ID for the migration ledger>",
  "visual": {"sourcePath": "Parent.html", "targetName": "Parent"}
}
```

```sh
node run.mjs plan /path/to/config.json
node run.mjs apply /path/to/config.json
node run.mjs verify /path/to/config.json
```

The browser uses the existing **Import from Notion** dialog. `plan` returns its counts and warning count. `apply` checks ZIP SHA-256, target, identity and counts again, then imports as new pages. It keeps the browser open until the tree and attachment counts are visible on the server. One output directory is one import attempt. If `apply` ends with `awaiting-server` or `partial`, inspect the receipt and the destination before starting a new attempt.

`verify` signs in to a fresh browser context and calls Tsuzunowa's server-backed export reader. It compares saved page, DB, row and attachment counts to the plan and checks the destinations of retained internal links. Use the optional `visual` setting for one HTML page in a flat ZIP or at a known path inside it. The comparison uses a local rendering of the export and the saved Tsuzunowa editor view, so typography and app layout may differ. Claude needs only the compact output from each command and the single `comparison.png` for visual checks. Keep the ZIP, full HTML, browser responses and detailed receipts local unless a specific issue needs inspection.

The HTML ZIP link check inventories page references in the body of every imported page and subpage. Relative references and Notion page URLs that match a page ID in the ZIP are redirected to that page's new Tsuzunowa location. The server read-back checks each source and destination pair, including back-links and repeated links. A link whose target is outside the ZIP is reported for review without expanding the import. Standalone page and DB links can become Tsuzunowa blocks. Section links open the destination page; preserving the exact heading scroll position is outside this preview. Full-fidelity equivalence, sharing permissions, comments, relations, formulas and views are also outside this preview.

The skill and first-party scripts are Apache-2.0 and include the full [license](LICENSE). The existing importer remains part of Tsuzunowa and retains its upstream notices. Playwright and fflate retain their own licenses. This license applies to the software and leaves the rights in users' exported content with their existing holders.

## Migration ledger

Set `ledgerParentId` before running `plan` to record this import. Choose a separate existing page you are authorized to use for migration management. The skill creates or reuses a dedicated **Notion移行台帳** database there during `verify`. It adds no fields or blocks to the imported pages or their ordinary views. Omit the setting for verification without a ledger.

Each matched ordinary HTML page gets a record with its Notion URL, clickable Tsuzunowa destination, automated fidelity status, and filterable difference reasons. The source URL comes from the HTML or an exported page ID; the URL is left empty when unavailable. Reasons include detected columns, callouts, embeds, and missing or incomplete link checks. **自動検査OK** means the current automated checks found no issue for that page. It is not a visual or semantic equivalence score. Database definitions and rows are included in the normal import counts; this ledger tracks ordinary pages.

Open **再移行候補** in the ledger and filter **差分理由** to the feature improved in the new version. The ledger keeps the skill fingerprint, server build, and first saved body hash for later comparison. Re-running `verify` reads the same records back without duplicating them or replacing a manual assessment. The ledger does not re-import or overwrite a page.
