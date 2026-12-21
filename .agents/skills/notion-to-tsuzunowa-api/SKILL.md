---
name: notion-to-tsuzunowa-api
description: Copy selected Notion pages and databases into Tsuzunowa using a user-configured read-only Notion API connection and Tsuzunowa Bridge. Use for structured source capture and database migration.
---

1. Read the [connected migration guide](../../../.claude/notion-connected-migration/RUN.md). Locate or create the run JSON for the selected source root and destination. Configure the user's authorized credentials through the local environment.
2. Install the runner's locked dependencies if needed. From the repository root, run `node .claude/notion-connected-migration/run.mjs plan-api <run.json>`, supplying the local environment file when needed as described in the guide. Review the compact summary. Inspect the `unavailableDatabases` entries in the plan if present.
3. Run `check-target` with the same configuration. Review the destination, visibility and differences, including any unresolved database references or ledger destination. Apply only to the authorized target and use `--allow-differences` only for accepted differences.
4. Run `apply` and then `verify` separately. Report the new root, confirmed counts and migration differences, including affected database views.
5. Use `status` and the same output directory to resume. Refresh an expired credential locally and resume the pending phase.

Keep tokens, raw source contents and detailed snapshots out of chat and version control.
