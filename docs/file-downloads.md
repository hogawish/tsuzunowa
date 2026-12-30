# Downloading attachments

A space can limit who may download its attachments: everyone who can see them,
editors and space admins, or space admins only. Whoever attached a file can always
download it, and "Can edit" on a page counts like an editor of the space, also for
the rows of its databases. Without the permission, an attachment that the app
cannot show itself, such as a ZIP, a PDF or an Office file, cannot be read either.
Pictures, video and audio are still shown, in the formats that all browsers
support. HEIC and TIFF are not among them.

This cannot keep people from taking what they can see. Screenshots, copied text,
and pictures, video or audio taken with developer tools stay possible, and files
that were saved earlier stay where they are.

Space admins choose this in the space settings, under **Downloads**, which also
shows how many people each choice lets download. A change applies from the next
file that somebody asks for, and is recorded in the
[access history](access-history.md). The settings are not shown in a personal
workspace.

The server decides each time that it hands out a file. The app asks as well, so
that it does not offer what will be refused.

## Where it applies

- **Save**, and duplicating a page into another space
- Every kind of export: HTML, PDF, Notion ZIP, Tsuzunowa files, and
  [static web pages](static-site-export.md). The page is exported, and what may
  not be downloaded is left out. A line in the export names it.
- "Copy to Notion"
- Agent keys, which may read what the person behind them may download. Pictures
  are no exception, since a key has no screen to show them on.
- Moving something to another space, which needs the permission in the space that
  it leaves

It does not matter whether a file is on the server or in an external storage.
**Whoever can open the external storage itself is not limited by this.**

Chats outside a space have no such setting.

## In the code

`readStoredFile` only takes the result of a check, so that code which hands out
attachments without one does not compile. The checks are in
`apps/server/src/lib/file-downloads.ts`.
