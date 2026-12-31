# Workspace requests

On a server where administrators decide who creates workspaces
(`workspace.creation` is `"managed"`), a person without that permission can ask
for one workspace. Nothing changes on servers with `"all"` or `"allowlist"`.

## Asking

**Create workspace** shows a form with a name and what the workspace is for.
Server administrators see what is written there, the name and email address of
the person who asks, and the time. The same place then shows whether the request
is waiting, and why it was returned. A returned request can be changed and sent
again, and a waiting one can be withdrawn.

## Deciding

**Server administration → Accounts → Workspace requests** lists what is waiting.
Its number is part of the one beside **Accounts**.

- **Approve** creates one empty team workspace with that name. The person who
  asked is its owner, and is recorded as the one who created it. They still
  cannot create others. To let someone create workspaces freely, use **Workspace
  creation access** instead.
- **Return** needs a reason, which the person who asked sees.

Below that are the decided requests, with who decided each one and when. They are
kept, and contain no title or text of any page.

## Rules that the server applies

- Only an active server administrator can list, approve or return requests of
  others. Being allowed to create workspaces is not enough.
- People see and withdraw only their own requests.
- A request is approved once. Two administrators pressing **Approve** at the same
  moment make one workspace, because it is created in the transaction that
  locks the request.
- An account that cannot sign in is not given a workspace. Its request waits.
- An account has at most one open request for an empty workspace, and ten open
  requests in total.

## Requests for a workspace on a device

A person who moves a workspace from a device here asks on the card of that move.
The form also says how many pages and rows, attachments and bytes it holds.
Administrators see that and no page of it.

Approving such a request creates nothing. It is a permission for the person who
asked, for 30 days, to move in what was asked for and up to 20% more, or 200
pages and rows and 100 MiB more, whichever is larger. An administrator can take
it back, with a reason, until it is used, and stop the move after that.
`lockUsableApproval` is the only way to use one. It refuses an approval that was
taken back, withdrawn, is too old, or belongs to someone else.

Server administrators need no approval. Everybody else on a managed server does,
also with workspace creation access. With `"all"` or `"allowlist"`, whoever may
create workspaces moves one in without asking, and others cannot.

## While a workspace moves in

- `POST /client/v1/accounts/workspace-moves` makes the workspace with the status
  `Moving`. Asking again with the same `moveId` gives the same one. With
  `resume` it never makes another: 404 says that the move was stopped.
- Only its owner can reach it, and only over the routes the move writes to. It is
  in no list, no administrator page, and in `moving` instead of `workspaces` in
  the account sync, so an app that does not know it leaves it out.
- The server counts the spaces, pages and rows and the bytes that arrive, and
  takes no more than was approved. A move without an approval has no such limit.
- `…/:moveId/open` makes it an ordinary workspace, once the device has checked
  that all of it arrived. `…/:moveId/cancel` deletes it as a whole, and the
  approval can be used again. An opened one cannot be cancelled.
- A move nobody goes on with stays hidden until its owner cancels it or an
  administrator stops it. Nothing deletes it by itself.
