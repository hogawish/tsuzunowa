# Workspace groups

This feature is currently an unreleased development candidate. It is not part of the published alpha images yet.

Expect frequent changes to the Groups interface, including how membership and access are shown in Space and page sharing. The permission model is also evolving. Rules for combining grants, inheritance, and revocation may change in later versions. This guide describes the current behavior; review the release notes and recheck effective access when upgrading.

## Manage groups

Open Workspace Settings → Groups as a workspace owner or administrator. Create a group, optionally give it a description, and add existing workspace members. Groups are scoped to one workspace. Adding a member does not invite a new account or change their workspace role.

In a Space's access settings or a page's Share dialog, use Group access to grant **Can view** or **Can edit**. Managing a target's grants requires that target's existing administrative permission. Group content grants do not grant workspace administration or the right to manage other people's access.

Permissions combine. An editor grant from any applicable group can add editing to an individual viewer grant. Removing a group or a membership removes that source only; an independent individual grant or another group can retain access. Existing individual inheritance remains unchanged. A viewer grant is not a deny. Explicit deny rules, nested groups, and OIDC provisioning are not implemented in this first version.

Page sharing retains its existing boundaries: the shared page and supported descendants are accessible, while its parent Space, unrelated siblings, and unrelated link targets remain private. Shared pages show the requesting user's applicable group sources. Personal Hide, saved views, filters, and Archive do not affect authorization.

## Membership changes and offline clients

The server evaluates current group membership for reads and writes, including export, file access, and synchronization. Connected clients update their role and editor state, stop revoked root subscriptions, clear node-backed cached data, and reset root cursors so that rejoining can synchronize again.

A disconnected client may still hold previously received content, and files already downloaded outside the application cannot be recalled. Access changes take effect on the server and are reconciled by clients when connected; this is not a remote-erasure guarantee. If editing permission is lost while an editor has an unsaved local change, a pending save is canceled and the UI reports it rather than presenting it as saved.

## Upgrade and review

The candidate adds server migration 35 (groups, memberships, grants, and a group-role field on the collaboration projection) and client workspace migrations 21–22 (group roles and a server-reported saved-document marker). Existing individual grants remain in their original storage. Use matching server and client versions for the feature; old clients do not understand the additional group role. Take the usual database and attachment backup together before any deployed upgrade.

Group changes are serialized per workspace and recompute affected effective Space collaborations from the individual and group sources. The projection supports the existing sync protocol; it is not the source of authorization. Page-only group grants use the existing shared-page HTTP paths instead of subscribing the user to a private Space root.

For review, the first implementation uses a workspace-wide reconciliation pass for group changes. Large installations should measure membership-change cost before deployment; targeted incremental reconciliation can retain the same authoritative model. Space member filters still describe direct individual collaborator entries; they do not expand private group membership into filter candidates.

Tests include separate synthetic users/workspaces, additive permissions, removal of one versus all sources, page inheritance, guessed/cross-workspace IDs, normal CRDT mutations, DB/export routes, pending upload authorization, an already-open socket, UI management, and draining a revoked client synchronizer. Review this feature through a dedicated PR and trial before merging or releasing.

The upstream workspace role-update bug linked from Issue #3 is tracked separately from group management.
