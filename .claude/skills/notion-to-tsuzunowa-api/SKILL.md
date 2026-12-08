---
name: notion-to-tsuzunowa-api
description: Copy a selected Notion page tree to Tsuzunowa through the read-only Notion API and Tsuzunowa Bridge, with resumable writes and saved link checks.
argument-hint: "[path to run.json]"
disable-model-invocation: true
---

1. Open [the migration guide](../../notion-connected-migration/RUN.md). Use the run configuration supplied in `$ARGUMENTS`, or ask for its path if it is missing. Confirm the selected Notion root and Tsuzunowa destination. Use the configured environment for keys.
2. Run `plan-api`. Use the compact summary. Keep the cached page content and credentials out of the conversation.
3. Run `check-target`. Review the page count, migration differences and who can read the destination. Run `apply` after the user has authorized that destination and any reported losses.
4. Run `verify` separately. Report the new root, saved page count, and any differences. Resume using the same local output directory.
5. If interrupted, run `status` with the same configuration. When a token expires, refresh it in the local environment and rerun the pending phase.

Apache 2.0. See the [repository license](../../../LICENSE).
