---
name: notion-to-tsuzunowa-api
description: Copy selected Notion pages and databases to Tsuzunowa through the read-only Notion API and Tsuzunowa Bridge.
argument-hint: "[path to run.json]"
disable-model-invocation: true
---

1. Open [the migration guide](../../notion-connected-migration/RUN.md). Use the run configuration supplied in `$ARGUMENTS`, or ask for its path if it is missing. Confirm the selected Notion root and Tsuzunowa destination. Use the configured environment for keys.
2. Run the local runner's `plan-api` subcommand. Use the compact summary. If it reports `unavailableDatabases`, use the corresponding list in `plan.json` to check which databases will be left as Notion links. Keep the cached page content and credentials out of the conversation.
3. Run `check-target`. Review counts, migration differences, and who can read the destination. Include the ledger destination in that review when configured. Run `apply` after the user authorizes the destination and any reported losses.
4. Run `verify` separately. Report the new root, saved counts and differences, including the affected DB views from the migration ledger. Resume using the same local output directory.
5. If interrupted, run `status` with the same configuration. When a token expires, refresh it in the local environment and rerun the pending phase.

Apache 2.0. See the [repository license](../../../LICENSE).
