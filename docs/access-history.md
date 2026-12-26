# Access history and access review

Administrators can see who can open what and why, who changed it, and what
deserves a second look. Workspace owners and administrators find **Access
review** in the workspace settings, for that workspace. Server operators
(`administration.operatorAccountIds`) find it in Server administration, for the
whole server or one workspace. The server checks this on every request. Members,
guests, administrators of other workspaces and Agent keys are refused.

## What is recorded

Each entry says when, by whom, about whom, where, and the access before and
after. "By whom" is a person, an Agent key, a management key, or the server
itself (sign-in, a background job, or the configuration).

- Workspace roles, including joining and removal, and account status, including
  suspension
- Who may open a space or chat
- Page shares, including the reach into folders
- Groups, their members, and what they may open
- Page and space invitations
- Agent keys and management keys, and membership delegation
- Workspace settings for Agents and space creation, permission to create
  workspaces, and the account verification mode
- Pages that move to another place, because that changes what they inherit
- Server operators, when the server starts with a changed configuration

Using a key, opening a page, and signing in are not recorded here. Neither are
other configuration changes, such as the lists of who may create workspaces or
spaces. Changes from before the update that added this are not known; the screen
shows when recording began.

## How it is recorded

Database triggers write `access_history` in the transaction of the change. A
change that fails leaves no entry, and new code that changes one of these tables
is recorded without doing anything. The server names the actor in a setting that
lasts for the transaction (`apps/server/src/lib/change-actor.ts`). A statement
outside a transaction, or made directly in the database, is recorded as "Not
identified". **Code that changes access should therefore run in a transaction.**

A new table that grants access needs a trigger of its own; add it in a migration
like `00063-create-access-history.ts`, and a test in
`apps/server/test/api/access-history.test.ts`.

The triggers for nodes only fire for spaces, chats and moved pages, so imports
of many pages are not affected.

Entries cannot be updated, and entries of the last 30 days cannot be deleted,
even by the server. A database owner can still disable the triggers. Entries
contain IDs, roles, group names, key names and invited email addresses, but no
page names and no secrets. Deleting a workspace keeps its entries until they
expire.

```json
{ "administration": { "accessHistoryRetentionDays": 400 } }
```

The default is 400 days, and the minimum is 31.

## How current access is decided

The report asks the same functions that the server uses to open a page
(`readPageAccess`), to sync a space or chat (`getRootSyncAccess`), and to enter a
workspace (`canEnterWorkspace`). It does not calculate access on its own.

People whose account is suspended keep their place in the workspace, but are not
counted among those who can open something. The list of people marks them.

Workspace owners and administrators cannot open every space. The names of spaces
and pages that the reader cannot open are hidden, and only their type and ID are
shown. This applies to the CSV files too.

"Worth checking" lists the spaces that only one person, or nobody, can manage
now, with that person. The names of spaces that the reader cannot open stay
hidden here as well. Personal workspaces are left out.
[Suspending accounts](account-suspension.md) says who counts as an active admin.

"Last active" is the latest sign-in or sync of a device that is still signed in.
Someone who has signed out everywhere has none.
