# Case-variant account inventory

Historical invitations may have created a pending account whose address differs in case from an existing account. Issue #39 tracks recovery of the affected memberships.

An active server operator can request `GET /client/v1/accounts/server-administration/account-recovery-inventory` with the normal authenticated account session. The response is private and non-cacheable. It lists groups of conflicting addresses, account IDs and statuses, and their workspace membership IDs, roles and statuses. There are up to 20 groups per response. Pass the returned `nextCursor` as the next request's `after` query parameter until it is null. Each page is read from a consistent database snapshot. Re-run the inventory if registrations or memberships change during review.

This endpoint is an inventory only. It never moves memberships, changes account status, or returns credentials. Account addresses are grouped using the database's lowercase comparison, without assuming other aliases refer to the same person.

## Repair one pair from the server

Use the account IDs from the inventory and confirm that the invitation was intended for the active account. Run the command with the server's PostgreSQL configuration and schema migration `00108` applied. The command runs locally with your database credentials. Pause the server, workers and other database writers and take a backup before applying or undoing a repair. The command takes transactional write-exclusion locks and stops if it cannot obtain them immediately.

```sh
node apps/server/dist/account-case-repair.js PENDING_ACCOUNT_ID ACTIVE_ACCOUNT_ID
node apps/server/dist/account-case-repair.js PENDING_ACCOUNT_ID ACTIVE_ACCOUNT_ID --apply
```

The first command previews one pair and lists membership actions or the columns that require review. The apply command rechecks the pair in the write transaction. It requires exactly two accounts at the case-folded address, an untouched pending invitation with no device or credentials, and an active account with a device. Suspensions, privileged or inactive-workspace membership transfers, outstanding page or Space invitations, and explicit references require manual review. Use the inventory and the ordinary invitation flow for those cases.

An eligible guest or collaborator membership moves with its existing workspace user ID and role if the active account has no membership there. Where both accounts have a membership, the pending membership is retired and the active account keeps its exact role and status, including a prior removal. The pending account is retained in an inactive state at a reserved `.invalid` address. It does not appear among the accounts that operators can suspend or resume, and only undo brings it back. The command checks scalar IDs, arrays, JSON and stored CRDT updates for references to the pending identity. This covers direct Space, page and group grants, record collaborator fields, and retained objects such as trash. It also covers the sign-in provider: an account that is connected to a person there, has an emergency sign-in link, or appears in the record of changes to the provider is not an unused invitation. A match blocks the whole pair. Append-only access history is retained under the original IDs.

The `account_case_repairs` journal records the pair, original addresses, affected memberships and resulting revisions. Repeating the same apply leaves the recorded result in place. To reverse immediately during the same maintenance window, run:

```sh
node apps/server/dist/account-case-repair.js PENDING_ACCOUNT_ID ACTIVE_ACCOUNT_ID --undo
```

Undo checks the journal, the identity and membership state, and current references before restoring the previous values in one transaction. If it reports a blocker, keep the journal and use the backup for an operator-reviewed recovery. Restart the server and workers after the repair or undo.
