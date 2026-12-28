# Page sharing and Space views

This fork keeps a page in its original Space. Sharing grants another member
access to that original, including its current child pages and owned databases.

## Roles

People have one role in the Workspace and one in each Space they can open. The
app shows a name for each role. Imports, CSV files, the API and Agents use the
value.

| Workspace role | Value          | What it allows                                                             |
| -------------- | -------------- | -------------------------------------------------------------------------- |
| Owner          | `owner`        | Change Workspace settings, choose owners and admins, delete the Workspace  |
| Admin          | `admin`        | Invite people, manage members, guests and groups                           |
| Member         | `collaborator` | Use the Spaces they join, as their role in each one allows                 |
| Guest          | `guest`        | Use what is shared with them, but not create Spaces or see email addresses |
| No access      | `none`         | Nothing: the person cannot open the Workspace                              |

| Space role  | Value          | What it allows                                        |
| ----------- | -------------- | ----------------------------------------------------- |
| Space admin | `admin`        | Edit content, manage who has access, delete the Space |
| Editor      | `editor`       | Create and edit content                               |
| Contributor | `collaborator` | View content and send messages in channels            |
| Viewer      | `viewer`       | View content                                          |

Earlier versions showed both `collaborator` roles as "Collaborator", and
`admin` in a Space as "Admin". Only the names changed. A Workspace role does not
open a Space by itself, not even for owners and admins. Whether members can
create Spaces is a [Workspace setting](../apps/server/README.md).

## Invite to a Space

Workspace owners and administrators who also administer the Space can open
**Space settings → Collaborators → Invite to Space**. [Find the people](#find-people-to-invite)
and choose **Can view** or **Can edit**.

Existing Workspace members, and people picked from the suggestions, receive Space
access immediately. For anyone else, copy the invitation link and send it to
them. They must sign in on the same server with the invited email address and
accept within seven days. Acceptance adds them as a Workspace Guest and grants
access to the Space at the chosen role.
Any separate Space or page permissions still apply. An invitation preserves an
existing stronger role. Cancel unaccepted invitations in the invite dialog and
manage accepted access in the Space's Collaborators list.

## Invite from a page

Open the page menu and choose **Share page**. Select **Can view** or **Can edit**,
then [find the people](#find-people-to-invite).

- An active member of the Workspace, or a person picked from the suggestions,
  receives access immediately.
- Any other recipient receives an invitation link to copy and deliver yourself.
  Workspace owner/admin permission and page administration are required to
  invite a new guest. The link is not sent by email.
- The recipient signs in or creates an account on the same self-hosted server
  with the invited email, then opens the invitation link. It expires after
  seven days and is consumed when accepted.
- Accepted pages appear under **Shared with me**. The recipient can save the
  regular page link or a link to an individual block.

**Can view** permits reading the page, its inherited descendants, owned database
records, and files referenced by the page body. **Can edit** also permits editing
the shared page body. Creating child pages, changing file/database references,
editing shared database records, and administering access continue to use their
existing Space permissions. Shared body edits save back to the same document.
A conflicting document revision asks the editor to retain changes and reload.

## Find people to invite

Sharing a page, inviting to a Space and inviting to the Workspace use the same
field. Type a part of a name or email address and pick a suggestion, or type a
full email address and press Enter. Add several people before choosing
**Invite**. If one of them cannot be invited, the others still are, and that
person stays in the field with the reason.

The server decides who can be found:

| You are                                            | You can find                                  |
| -------------------------------------------------- | --------------------------------------------- |
| Someone who administers the page or Space          | People in the same Workspace                  |
| Also an owner or administrator of a team Workspace | Everyone with an active account on the server |
| A guest, or without permission to share            | No one                                        |

- Finding people outside the Workspace takes at least two characters. It is
  unavailable in personal Workspaces, in Workspaces created before the server
  recorded their kind, and while `workspace.creation` is `all`, because then
  anyone could create a team Workspace and look through the server's accounts.
- Suspended accounts are not suggested and cannot be added to a page, a Space
  or the Workspace. A link sent to one works only after the account is resumed,
  and only until the link expires.
- Guests do not see email addresses. A guest who administers a page chooses
  people in the Workspace by name in **Share page** instead.
- Accounts awaiting approval or verification, and people removed from the
  Workspace, are not suggested. Invite them by their full email address where
  that is possible.
- An email address matches by the part before `@`. A shared domain does not
  list everyone who uses it.
- A search returns up to ten people, without a total or a next page. Each
  account may search 60 times a minute and 600 times a day. Change this with
  `rateLimits.inviteeSearch` and `rateLimits.inviteeSearchDaily`. Inviting by
  full email address keeps working after the limit.
- Suggestions show the name, picture, email address and current access. People
  who already have the chosen access or more cannot be picked again. Someone
  who can view can be picked while **Can edit** is selected. To lower access
  given on a page, remove it and invite the person again.
- Someone outside the Workspace who is picked from the suggestions joins as a
  guest as soon as you choose **Invite**, without an invitation link. The field
  says so before you invite them. Their open app shows the Workspace and who
  invited them, and they receive an email if the server sends email. A person
  removed from the Workspace cannot be added this way.
- An address typed in full gets an invitation link unless the person is already
  in the Workspace. The field does not say whether it has an account.
- Only people who can search the whole server can add someone directly. The
  server checks this again for every invitation, along with the permission to
  manage the page or Space.
- Agent keys cannot use this search.

## Understand inherited access

Sharing a parent page extends access through child pages as the tree changes.
Folder nodes do not extend this page-sharing inheritance to their contents.
Keep private internal notes outside that shared parent.

Page grants combine with access granted through the original Space or other
shared ancestors. The strongest applicable page grant wins. A direct Can view
grant on a child does not reduce Can edit inherited from a parent.

Remove the grant on **Share page**, or open the Workspace user list and its
**Page access** control to adjust grants on pages you administer. Remove all
applicable grant paths when ending someone's access. Existing copies or files
already downloaded remain in the recipient's possession.

An embedded view of an existing database also checks access to its source page.
Linking to a private database does not grant access to it. A file removed from
the page body by Undo is excluded from the shared file list and download path.
Administrators can inspect unused images for manual cleanup.

The server checks Workspace membership and page/file permissions on each
request. The sharing feature operates inside one Workspace. Workspace owner and
Space admin are distinct roles.

## Reference a page from another Space

A Space administrator can open the Space's **… → Page references** menu and
add an existing page. The sidebar entry points to the same original page.
Members see the reference when they also have access to its source page.
Grant source-page access separately to the intended recipients.

## Find and organize Spaces

Use **Search Spaces** and **Sort and filter Spaces** in the sidebar.

- Search matches Space names.
- Member and tag conditions combine with AND between fields.
- Within Members or Tags, select **Match any** or **Match all**.
- **Advanced filter** builds nested groups using **Match all (AND)** and
  **Match any (OR)**. Available fields are Space name, Member, and Tag.
  The advanced group and quick filters must both match.
- The member and tag selectors are built from Spaces the current user can read.
- Space tags are optional and editable in Space settings by its administrator.

Personal pins, sort choice, saved views, and hidden Spaces are stored in the
current user's local client metadata. They persist in that browser profile.
Cross-device synchronization of these preferences is not implemented.

**Hide Space for me** only changes your sidebar. Enable **Include my hidden
Spaces** to find it and choose **Show Space again**. Hide does not change
membership or the page's shared archive state.

## Save and send a view

1. Set the quick and advanced conditions and choose a sort order.
2. Enter a **View name** and click **Save view**.
3. Click **Copy view link** and send it to another user of the same Workspace.
4. The recipient opens it, signs in if needed, and can click **Save view** to
   keep it in their own sidebar.

The link contains the name, conditions, and sort choice at the time of copying.
Later changes require copying and sending a new link. A view link does not add
Space or page permissions. Each reader's own Hide and pin preferences still
apply. Links made before match-mode options existed keep their original AND
behavior.

The URL fragment contains the view configuration, including its name, filter
text, tag labels, and member IDs. Share links with recipients who should receive
that configuration. A recipient may see fewer results because of their access.

For example, let both animation and background teams read three Spaces. Tag the
animation Space and common-specification Space with Animation, and tag the
background Space and common-specification Space with Background. Saving a view
for each tag gives two entry points with the same common-specification original.
