# Case-variant account inventory

Historical invitations may have created a pending account whose address differs in case from an existing account. Issue #39 tracks recovery of the affected memberships.

An active server operator can request `GET /client/v1/accounts/server-administration/account-recovery-inventory` with the normal authenticated account session. The response is private and non-cacheable. It lists groups of conflicting addresses, account IDs and statuses, and their workspace membership IDs, roles and statuses. There are up to 20 groups per response. Pass the returned `nextCursor` as the next request's `after` query parameter until it is null. Each page is read from a consistent database snapshot. Re-run the inventory if registrations or memberships change during review.

This endpoint is an inventory only. It never moves memberships, changes account status, or returns credentials. Account addresses are grouped using the database's lowercase comparison, without assuming other aliases refer to the same person.

Before implementing or applying a repair, verify that the active account is the intended owner of the invitation and that the original invitation was intended for that account. A pair with multiple registered accounts, verified identity conflicts, overlapping workspace memberships, direct space/group/page permissions or user references requires explicit resolution. A dry-run repair must enumerate affected memberships and references, preserve appropriate roles and data, reject ambiguous grants, provide a rollback strategy, and re-check the source/target identities and permissions before commit. Until a repair is available, workspace admins can re-invite the intended lowercase account through the normal invitation flow and review the old pending membership separately.

