# Access history and access review

Administrators can see who can open what and why, who changed it, and what
deserves a second look. Workspace owners and administrators find **Access
review** in the workspace settings, for that workspace.
[Server operators](first-operator.md#who-is-an-operator) find it under Server
administration → Security, for the whole server or one workspace. The server
checks this on every request. Members, guests, administrators of other workspaces
and Agent keys are refused.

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
- Workspace settings for Agents and space creation, the people who may create
  spaces, permission to create workspaces, and the account verification mode
- Who may download attachments in a space
- Pages that move to another place, because that changes what they inherit
- Server operators: the one who registers with the setup link, those who are added
  or removed in the app or added on the server, and changes to the configuration
  when the server starts with them
- The IP restriction: whether it is on, and that its addresses changed, but not
  the addresses (see [IP restriction](ip-restriction.md))
- Changes to the [sign-in provider](sign-in-provider.md) and to the accounts
  connected to it, without secrets or addresses

Using a key, opening a page, and signing in are not recorded here. Neither are
other configuration changes, such as the server's own lists of who may create
workspaces or spaces. Changes from before the update that added this are not known; the screen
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
page names and no secrets, except for what an owner writes as a reason (see
below). Deleting a workspace keeps its entries until they expire.

```json
{ "administration": { "accessHistoryRetentionDays": 400 } }
```

The default is 400 days, and the minimum is 31.

## Owners who become administrator of a space

Workspace owners cannot open every space, and that is intended. When a space
needs them, for example because its only administrator has left, an owner can
make themselves its administrator: **Access review**, **Spaces and pages**, **Who
can open it**, **Become a Space admin**. The name of the space stays hidden
until then. A reason is required. Nobody is notified.

Only an owner who signed in on a device can do this. Workspace administrators,
server operators, Agent keys and management keys cannot. It works for spaces, not
for chats. The access and the entry with its reason are written in one
transaction, so neither exists without the other.

The reason is kept in the `reason` column of the entry. It may be read by the
current administrators of that space and by the workspace owners. Everyone else
who can read the history sees only that a reason was given. The same goes for
Server administration and for all CSV files, whoever asks. Because the reason is
part of the entry, it cannot be edited and expires with it.

Administrators of the space find these records in the space settings, under
Collaborators, together with what happened to that person's access afterwards.

An owner who adds themselves to a group that can open the space is not asked for
a reason. The change to the group is recorded like any other.

## Role names in the CSV files

The columns "Workspace role", "Access", "Before" and "After" hold the values
that the API and CSV imports use, such as `collaborator`. The columns at the end
whose title has "(name)" hold the [names shown in the app](sharing-and-space-views.md#roles),
such as Member for a workspace and Contributor for a space. New columns are
added at the end, so that the position of the others stays the same.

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
