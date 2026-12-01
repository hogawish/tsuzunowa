# Workspace groups and group permissions

Status: design basis for the unreleased `feature/group-permissions` candidate. Additive permissions without deny were approved for the initial implementation; see [the feature guide](group-permissions.md) for its implemented scope and limitations. Tracks [Tsuzunowa #3](https://github.com/hogawish/tsuzunowa/issues/3).

This proposal was checked against public `main` at `face65a23a9c92a6ece732c4e30b8ccb5881563e`. It does not include the separate static-export or local-agent-plugin experiments. Source observations below are static inspection, not runtime reproductions or completed security tests.

## Outcome and first scope

Let an administrator maintain a workspace group such as Animation, Background, or Company A, then grant it access to multiple Spaces or selected pages. Adding or removing a member should update access everywhere the group is used without manually editing each page. Saved views, tags, personal Hide, and Archive remain presentation/lifecycle controls; they do not grant or revoke access.

The first feature should include:

- Workspace-scoped groups with a name, optional description, stable ID, and manually managed membership of existing active workspace users.
- Create, rename, delete, add member, and remove member in workspace settings, initially for workspace owners/admins. Group membership never grants workspace administration.
- A group selector in Space access management and page sharing with `Can view` and `Can edit`. Keep existing individual administration and Space roles working; group-admin and nested-group features can be scoped later.
- An effective-access explanation showing the applicable individual and group grants. An administrator sees the full audit view; ordinary users only see authorized information, not every group or its membership.
- Membership/grant changes enforced by the server, reflected in connected clients, persisted across reload, and honored after reconnect. Page-only access must not expose the parent Space or sibling pages.

No auto-enrollment of external accounts or workspace invitations is implied by selecting a group. A workspace guest may receive a content grant without being promoted to collaborator/admin. Existing workspace status/role gates remain in force.

OIDC provisioning is an important follow-up, not a dependency for testing manual groups. Nested groups, explicit deny rules, and group content-admin roles are not first-slice requirements; these are scope choices, not claims that the product can never support them.

## Findings in the current source

| Area                 | Observation                                                                                                                                                                    | Design consequence                                                                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node role resolution | `packages/core/src/lib/nodes.ts` walks the node tree and takes the last matching individual collaborator role.                                                                 | Do not replace existing individual inheritance with an unconditional maximum over ancestors. Preserve user-only outcomes.                                             |
| Role levels          | `packages/core/src/lib/permissions.ts` distinguishes viewer, collaborator, editor, and admin at node level, separately from workspace roles.                                   | Resolve content permissions without converting a group editor into a workspace admin or removing legacy role distinctions.                                            |
| Space collaboration  | `packages/core/src/registry/nodes/space.ts` stores a user-ID-to-role collaborator map.                                                                                         | A group ID must not be passed off as a user ID or silently expanded into this map.                                                                                    |
| Root synchronization | `apps/server/src/lib/collaborations.ts`, `synchronizers/collaborations.ts`, and `services/socket-connection.ts` use per-user collaboration rows and root subscriptions.        | A group ACL alone is insufficient: derive effective per-user sync roots and handle removal, queued output, reconnect, and role changes.                               |
| Page sharing         | `apps/server/src/lib/page-shares.ts` queries individual grants and resolves editor if any applicable page grant allows editing.                                                | Integrate group grants into this path as well as ordinary node access, preserving the existing page-sharing semantics.                                                |
| Sharing schema       | Migrations 33/34 define individual page grants and page invitations.                                                                                                           | Add group/principal storage without rewriting old individual grants or claiming existing rows already support groups.                                                 |
| Client revocation    | `packages/client/src/services/workspaces/collaboration-service.ts` removes root nodes/interactions/reactions on collaboration deletion; sync service stops root synchronizers. | Audit documents, search indexes, pending writes, file caches, open editors, and page-sharing caches too; current code inspection does not establish complete erasure. |
| Export and files     | `apps/server/src/lib/page-export.ts` and the workspace file download route make their own permission checks.                                                                   | Reuse one effective-access service consistently for HTTP, mutations, synchronization, attachments, links, DBs, and export.                                            |
| Identity integration | Search of server/core/client sources found Google login but no generic OIDC group provisioning implementation.                                                                 | Do not advertise an existing configurable OIDC group-sync hook. Design identity mapping as a separate deliverable.                                                    |

## Related upstream bug fixes

[PR #372](https://github.com/colanode/colanode/pull/372) and [PR #373](https://github.com/colanode/colanode/pull/373) concern workspace user role updates, not group management. Their described actor/target distinction also matters in this fork:

- `packages/client/src/handlers/mutations/users/user-role-update.ts` uses `input.userId` both to locate the acting user's workspace service and in the target user's API path.
- The mutation input has no separate `targetUserId`; `workspace-user-role-dropdown.tsx` passes the target user's ID as `userId`.
- `packages/client/src/services/workspaces/user-service.ts` emits `user.created` from both upsert and sync paths, including an update that returns a row.

The server role-update endpoint already checks actor authorization, target workspace, self-change, owner changes, and admin management. Preserve these checks. The source findings support a focused follow-up fix with actor/target regression tests and update-event tests; they do not prove that an unauthorized role change is possible. Reproduce the UI failure separately before claiming runtime validation. Do not cherry-pick an upstream PR blindly: names and implementation differ in this fork.

## Proposed access semantics

1. First require a valid account and active membership in the target workspace. A group cannot restore access after workspace removal or cross a workspace boundary.
2. Evaluate the existing individual node path and individual page-sharing paths with their current rules. With no group grants, the results must match the baseline exactly.
3. Evaluate applicable group grants for the user's current memberships. For node paths, define the same nearest-applicable override within each group; for page shares, use the existing ancestor grant semantics. Combine independent authorized sources by the strongest applicable allow while preserving the legacy collaborator/editor/admin distinctions.
4. A viewer grant is not a deny. A group viewer grant must not reduce an independent individual editor grant. Removing one grant removes only that source; any remaining individual or other-group grant can retain access. The UI must explain why access remains.
5. Granting a group a page includes the descendants allowed by existing page-sharing rules, not unrelated linked pages, parent Spaces, or sibling pages. A linked DB or attachment still needs the appropriate authorization; a link is not a grant.
6. Group deletion removes its memberships and grants, then recomputes access from remaining sources. Rename never changes grants because they use stable IDs.

These are proposed semantics to validate against compatibility fixtures, not an approved rewrite of the existing ACL model. Keep one server-owned effective-access service and a matching client representation; UI checks are not the authority.

## Storage, APIs, and synchronization direction

Use workspace groups, group memberships, and group content grants as distinct authoritative records. Membership references workspace user IDs, not email addresses. Composite workspace foreign keys or equivalent transactional checks prevent cross-workspace membership and target references. Keep source attribution so group removal cannot accidentally delete a direct user grant.

Existing individual node attributes and `page_shares` can initially remain intact. A group-grant table can identify target kind (`space` or `page`), target ID, group ID, and role. Changes need monotonic revisions/deletion information and audit metadata. Exact schema, indexes, migration numbers, and client protocol additions remain implementation work.

For Space access, derive effective per-user collaborations for the existing synchronization mechanism. Those rows are a projection, not a replacement for grant provenance. Recompute from every surviving source when membership, role, grant, or target ancestry changes. Avoid copying group members into the user-editable collaborator map, which loses provenance and can disclose membership. Client authorization must also understand the effective result; merely creating sync-root rows does not update `extractNodeRole`.

Proposed endpoints belong under the authenticated workspace context: group CRUD, membership add/remove, and target grant CRUD. Group CRUD/membership require workspace owner/admin; granting a group on a Space/page additionally requires the same target-management authority as individual sharing. Do not add group editing to ordinary document CRDT attributes. Use typed core schemas, workspace query/mutation conventions, and explicit acting `userId` versus `targetUserId`/`groupId` inputs.

Membership/grant mutation and invalidation must be coordinated transactionally, with reliable event delivery or reconciliation after commit. A delayed projection cannot authorize a revoked user: server reads/writes must consult current authoritative access, or a revision-consistent projection whose stale state fails closed. Update active sockets and discard queued unauthorized messages; verify this during an already-open subscription, not only when reconnecting.

On the client, refresh effective roles, close or downgrade editors, stop unauthorized subscriptions, invalidate page/DB/search/download caches, and reject queued writes on reconnect if authority was lost. A disconnected client cannot be forced to erase content it already received. Explain that limitation plainly; do not promise remote erasure or invalidate someone else's independent access.

## UI and example fixture

Workspace settings gets Groups alongside Members. Target sharing shows People and Groups, individual/group grants, and inherited sources. Member/tag filter candidates and saved-view results continue to be filtered by effective visibility. Personal Hide stays personal.

Use synthetic users and these groups/targets:

- Everyone: Company knowledge Space, viewer.
- Animation: same Space, editor, plus project-spec page editor.
- Background: same Space, editor, plus project-spec page viewer.
- Company A and Company B: separate private Spaces, with a common specification shared to both groups. Each company must not see the other Space, internal notes, or unauthorized member/tag candidates.

Test users with multiple memberships and independent direct grants. Removing Animation while Everyone remains should downgrade to viewing, not hide the Space or preserve editing. Removing the final source should revoke access. The Everyone group is manually populated for the first fixture; automatic membership for all future workspace users requires a separate explicit policy.

## Verification plan and delivery sequence

| Slice                 | Required evidence before integration                                                                                                                                                                                                            |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Role-update fix       | Reproduce actor A changing target B; assert B's URL and A's workspace context, unchanged actor/other workspaces, update events/rendering, existing owner/admin guard behavior. Separate `fix/*` PR.                                             |
| Groups and membership | Owner/admin management; viewer/editor cannot self-enroll, forge grants, or enumerate unauthorized memberships. Rename/delete/idempotency and cross-workspace IDs.                                                                               |
| Grant resolver        | Golden baseline with no groups; viewer/editor combinations, nearest-path and page inheritance, two memberships, direct plus group sources, deletion/demotion, moved pages, guest and removed-user cases.                                        |
| HTTP and data         | Identical enforcement for page/DB row reads and writes, attachments and uploads, references, export, direct guessed IDs, and search/member/tag candidates.                                                                                      |
| Live synchronization  | Start from an open socket/editor; remove/demote membership; assert no subsequent unauthorized payload, mutation, or download, correct roots and client cache handling; then reconnect/reload. Test events racing with writes and stale cursors. |
| Migration             | Empty/new and existing schema-34 fixtures, preserved individual grants, no implicit group access, database plus attachments backup/restore, client-version compatibility and reconciliation on restart.                                         |
| Demo                  | Separate synthetic Company A/B sessions and Animation/Background views; verify newly visible and revoked content by server readback, not UI alone. No changes to the current 18400 trial until separately scheduled.                            |

Suggested order: focused role-update fix; group storage and management; shared effective-access service plus server/client sync and revocation; target-sharing UI and synthetic demo; OIDC follow-up. Each deliverable uses a dedicated branch and a focused PR. Passing tests alone does not authorize merging into main or releasing. This document adds no runtime code, schema, live grants, or identity settings.

## OIDC follow-up questions

Use [upstream #229](https://github.com/colanode/colanode/issues/229) as the use-case source. Before implementation, define trusted issuer/client configuration, stable external group identifiers, group claim mapping/allowlists, account linking, and what happens when a group disappears or the IdP is unavailable. Separate manually managed and externally managed memberships so one synchronization path cannot erase the other.

Login-only reconciliation does not promptly revoke a member who stays logged in. Choose and document refresh, provisioning/event, or other reconciliation behavior and its latency; evaluate SCIM separately if needed. Do not auto-promote externally named groups into workspace owner/admin or trust unverified client-supplied claims. Provider-specific integration and live credentials are outside this first design slice.
