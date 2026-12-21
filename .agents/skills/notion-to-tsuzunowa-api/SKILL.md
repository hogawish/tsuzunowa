---
name: notion-to-tsuzunowa-api
description: Copy selected Notion pages and databases into Tsuzunowa using a user-configured read-only Notion API connection and Tsuzunowa Bridge. Use for structured source capture and database migration.
disable-model-invocation: true
---

Start this workflow only when the user explicitly invokes this skill. An invocation alone does not authorize destination writes or acceptance of migration differences.

1. Read the [connected migration guide](../../../.claude/notion-connected-migration/RUN.md). Use the user's run JSON or create it from their selected source root and destination after confirming both. Use the credentials already configured in the local environment.
2. Install the runner's locked dependencies if needed with `npm ci --prefix .claude/notion-connected-migration`. From the repository root, run `node .claude/notion-connected-migration/run.mjs plan-api <run.json>`, supplying the local environment file when needed as described in the guide. Review the compact summary. Inspect the `unavailableDatabases` entries in the plan if present.
3. Run `check-target` with the same configuration. Review the destination, visibility and differences with the user, including unresolved database references or the ledger destination. Run `apply` only after the user authorizes the destination and any reported losses. Use `--allow-differences` only for differences the user has accepted.
4. Run `apply` and then `verify` separately. Report the new root, confirmed counts and migration differences, including affected database views.
5. Use `status` and the same output directory to resume. Refresh an expired credential locally and resume the pending phase.

Keep tokens, raw source contents and detailed snapshots out of chat and version control.
