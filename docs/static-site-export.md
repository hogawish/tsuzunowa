# Export as static web pages

**Settings gear → Export page → Export as static web pages** writes a page and
everything below it as one ZIP. Unpack it and open `index.html`; it needs no
server and no Tsuzunowa.

There are two ways to get it, and both write the same archive:

- **Download web pages** starts at once. The server writes the archive while it
  is being downloaded, so its size is not limited by the memory of the browser.
- **Prepare on the server** writes it to the disk of the server first. The
  window can be closed meanwhile. The same window lists the exports of the page
  that are ready, for a day.

An Agent key can ask for the second way too: see
[Static web pages](agent-api-keys.md#static-web-pages).

## What is in it

- The page as `index.html`, everything below it under `pages/`, attachments
  under `files/`, and a list of all pages as `contents.html`.
- A sidebar with the exported page at the top and everything below it, in the
  order of the app. Databases open to their views. Rows have no line, as in the
  app, and folders open here, which they do not in the app. What lies above or
  beside the exported page is not named. Without scripts, `contents.html` lists
  the same pages.
- Every database with its views as tabs. Table, list, gallery and board look
  as they do in the app. Calendar, timeline and canvas are shown as a table,
  with a note. Rows can be filtered, sorted and searched in the browser.
- The display names of people who appear on its pages, such as in an assignee
  column or a mention. No email addresses, pictures or ids of people, and nobody
  who does not appear.
- Nothing that the person who exports may not read.

## Which rows and columns are in it

A page can be handed to people who must not see everything, so what a view
hides is not in the archive at all: not in a table, not as a page of its own,
not as an attachment, not as the title of a related row.

A row is included when at least one of these shows it:

- a view of a database below the exported page. Views that were made only for
  one place in a page count when that page is exported.
- a view of a database elsewhere, if an exported page embeds that database.
  **All tabs of that database count, not only the one the page shows.** The row
  and its body are included, the pages below the row are not.

A column is included when one of those views shows it. **A row or column hidden
in one view is therefore still included if another view shows it.** Check all
views of a database before handing the archive to somebody.

A related row that is not included is only counted ("1 not included").

A rollup column shows the results that the server has saved, also when the rows
behind them are not in the archive. Its heading says how it is calculated, such
as "Sum of Hours in Tasks". **That names the relation and the number column,
even if no view shows them.** A result that a change has made out of date is
written as "Calculating", without the old number, and a view that filters or
sorts by one says that rows may be missing or in another place. If the person who exports may
not read the related database, the column says "Not available". A filter or a
sort by a rollup works as it does for that person in the app.

"Also add a table with all rows and columns" lifts this for the whole export.
It is off unless chosen.

## Attachments that cannot be read

The export goes on without them. Their place keeps the name and the reason, and
`missing-files.html` and the export dialog list them with their page. If a page
or a database itself cannot be read, the export stops, and the browser reports
the download as failed.

Attachments above the chosen size are left out on purpose. Their place says so,
and they are not in that list.

Whether an attachment may be in an export at all is decided in one place,
`canTakeFile` in `apps/server/src/lib/static-site/access.ts`, for people and for
keys, when the archive is written and each time that a kept one is fetched. One
that may not is listed like one that cannot be read.

## When the download breaks off

The browser shows the download as failed. **Download web pages** has to start
over; its window says that it was interrupted. One that was prepared on the server is still there:
**Download** fetches it again from the beginning, without writing it anew. The
resume button of the browser does not work, as each address works once. Agent
keys can go on where it broke off, with `Range`. For a large export over a slow
connection, prepare it on the server first.

## Security

- Text is always written as text. The pages carry a content security policy that
  runs only the script of the export, and links that are not web or mail
  addresses lose their address.
- The browser downloads by an address with a random ticket. It works once, within
  a minute, and access is checked again when it is used.
- Each server process writes two exports at a time, and one per person. Exports
  for Agent keys count for the person the key belongs to.

## Exports that the server keeps

- Each person has at most five in a workspace, with those of their Agent keys.
  Failed ones do not count. They are deleted after 24 hours, or before that by
  the person or the key.
- They belong to the person or the key that asked for them. Nobody else can
  fetch them, and a person does not see those of their keys.
- **Access is checked for every page, database and row in the archive each time
  it is fetched**, and for every database that its rollups read. If one of them
  was moved out of reach or closed to the reader, the archive is not handed out
  any more. If something was only deleted since then, what was above it decides.
- An export is refused before it starts when the disk is running low, and before
  the archive is written when the pages and attachments found would not fit. A
  tenth of the disk, or twice the largest attachment, stays free.
- They are in `static-sites` below the directory of the attachments. With any
  other storage they are in the directory for temporary files, on the server
  process that wrote them, and only that one can hand them out.
- An export that was being written when the server stopped does not go on. It
  disappears after a few minutes, and its unfinished file within the hour.

## Differences from the app

Uploaded icons of pages are shown as the first letter of the title. Those of
containers are included as images, and one that the server cannot read leaves an
empty square. Code has no syntax
colors, Mermaid diagrams are shown as their source, and only the light
appearance exists. Comments, history and sharing are not included.
