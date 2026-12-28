# Sharing pages below folders

Page sharing keeps its existing scope by default. Every individual and group
grant starts with **Pages in folders: Off**, including existing grants and
invitations. Changing a role preserves this setting.

A page administrator can review the additional pages for an existing grant
and turn folder sharing on. The review names the shared page, recipient or
group, the current additional pages and their paths. The confirmation also
covers pages placed in that hierarchy later. A changed grant or hierarchy,
expired review or lost management permission requires a fresh review. Turning
it off does not require a review.

For example, sharing `Project → Folder → Notes` with this setting on lets the
recipient open Notes through the shared-page navigation. This added access is
view-only, even if the grant on Project permits editing. An independent editor
grant on Notes or its Space still works.

The path must follow current database parent relationships within one Workspace
and one real Space root. Only pages and folders may bridge the shared page and
the target page. Links and Linked DB references do not establish a path.
Folders are shown as path labels; this does not share the folder itself.

The additional scope includes ordinary page text and attachments genuinely
placed in that page under the existing ownership, status and placement rules.
It does not grant access to files or databases directly under a folder, the
page's owned databases or records, Linked DB targets, other Spaces, exports,
Notion transfers or repair operations. Those retain their existing independent
authorization.

The additional access follows OFF, grant removal, group membership changes and
page moves. It does not create offline body-cache entries. Existing independent
Space or explicit page access retains its existing behavior. Roles, invitations,
publication and normal database access keep their existing defaults.

The backend uses migration `00059`: two per-grant booleans defaulting to false
and short-lived scope reviews. Reviews retain token and structural digests,
actor and grant identifiers and expiry, not page text or names. Successful ON
consumes the review; periodic cleanup removes expired reviews.

## Moving a folder

A space administrator can move a folder with **Move to…** or by dragging it in
the sidebar: to the top of a space, below a page, or into another folder. Its
contents move with it. The place it is moved to decides who can see it; access
that came from the old place does not follow. The review counts what people can
read inside the folder: pages, databases, files and pages in folders below it. A
person who keeps part of it is listed under **Will see more/less of what is
inside**.
