# Moving pages and databases between Tsuzunowa workspaces

A page or a database can be written to a file and brought back in another
workspace, on the same server or on a different one. This describes the file,
what an import does with it, and what does not survive the trip.

## Using it

- **Export.** Settings gear of a page or database → **Export page** →
  **Tsuzunowa file**. It reads the synced version of everything below that page
  the person can read, shows how much there is, and downloads one ZIP.
- **Import.** Settings gear of the destination page, or the menu of a Space →
  **Import from Tsuzunowa**. It shows what is in the file and what cannot be
  carried over before anything is written, then creates new pages.

- **Export some rows.** Tick rows in a table → **Export selected**. The file
  holds those rows with their bodies, attachments and the pages in them, and
  the columns and views of the database.
- **Add rows to a database.** Settings gear of a database → **Import from
  Tsuzunowa**. It asks whether the rows go into this database or into a new one
  next to it. Any file made from a database works, whole or not.

## Why this is not part of the Notion ZIP

The Notion ZIP turns values into text on purpose, because Notion reads HTML and
CSV. A second file inside that ZIP was considered and rejected:

- the ZIP is handed to Notion, and would carry the ids and the address of the
  source workspace along with it;
- the HTML writer refuses some pages (an image it cannot convert stops the
  whole download), which must not stop a transfer that needs no HTML;
- the Notion ZIP stays exactly as it was.

The dialog that imports Notion files recognises a Tsuzunowa file and says where
it belongs.

## The file

The [OneNote converter](onenote-import.md) also writes this format and uses the same preview and import flow.

```
tsuzunowa.json      everything except the attachments
files/<number>      the bytes of each attachment
```

`tsuzunowa.json` has `format: "tsuzunowa-transfer"` and a whole number
`version`. A reader refuses a version it does not know and says so; it never
guesses. A change that an old reader would get wrong needs a new number.

| Key       | Holds                                                                |
| --------- | -------------------------------------------------------------------- |
| `source`  | Address and workspace id the file came from                          |
| `nodes`   | Pages, folders, databases and records, parents before children       |
| `files`   | Name, type, size and archive path of each attachment                 |
| `icons`   | Uploaded icon images of pages and containers                         |
| `people`  | Names of the people that values and filters refer to                 |
| `outside` | Names of the pages and records that are referred to but not included |
| `notes`   | What the export already had to leave out                             |

A node keeps its original `id`, its body as blocks, and for a database its
columns, options and views in the same shape the application stores. Siblings
are in the order the sidebar shows them.

Version 2 is for moving a [whole library](tsuzunowa-handoff.md). It adds
`spaces`: their names, icons, descriptions and tags, and how the pages in them
are laid out, but not who is in them. The nodes right under a space have its id
as their parent. The import of a page refuses such a file.

Email addresses are left out unless the person ticks the box that adds them.
Names are always in the file, because a name is what remains of a person the
destination does not have.

## Ids

Every node, block, column, option, view, filter and sort gets a new id, except
in [a move](#moving-pages-out-of-a-library), which can be repeated. The
same pass rewrites everything that points at one: links and links to a block,
page and folder blocks, embedded databases and their view, relations and the
database they point into, and inside a view the columns, filters, sorts,
grouping, chosen rows, saved row and card order, timeline and canvas.

New ids are handed out in the order of the file. The sidebar and an unsorted
table order by id, so the order survives.

The original id is kept as the metadata property `tsuzunowa.id` of the new
node. Nothing reads it yet; it is there so that a later import can tell an
update of the same row from a new one. The node ids of Notion are not copied,
for the same reason that duplicating a page does not copy them: two nodes
would claim to be the same Notion page.

## Something the file points at but does not hold

Nothing is dropped without a trace.

| Reference            | Same id is readable in the destination | Otherwise                                   |
| -------------------- | -------------------------------------- | ------------------------------------------- |
| Link                 | Kept                                   | Points at the source address                |
| Page or folder block | Becomes a link                         | Becomes a link to the source address        |
| Embedded database    | Kept as a linked view                  | Becomes a line of text with its name        |
| Relation             | Kept                                   | Name goes to a text column "… (not linked)" |
| Person in a column   | Kept, or the person picked on import   | Name goes to a text column "… (not linked)" |
| Value in a filter    | Kept                                   | Removed from the filter                     |
| Attachment not read  | —                                      | Becomes a line of text with its name        |

"Readable in the destination" is what makes an export that is imported into its
own workspace keep its relations to records outside the file.

People are matched by id, then by email address when the file has them, then by
a name that exactly one person has. The import shows the match for each person
and lets it be changed before anything is written.

## Adding rows to a database that is already there

A file made from selected rows looks like one of the whole database with fewer
rows in it. Rows that were not selected are only named, when a relation of a
selected row leads to them, and follow the table above.

When the rows go into an existing database, that database decides:

- A column takes a value when it has the same name, ignoring spaces around it,
  and the same type. A relation also has to lead into the same database.
  Nothing is converted or guessed.
- A name that several columns have, here or in the file, does not say which one
  is meant. Such a column is shown with its values and the columns it could go
  to, and is left out unless the person picks one. A column that has the same
  id is the same column and needs no question.
- Columns without a match are listed before the import, each with the number of
  values left out.
- An option is matched by its name. Options the database does not have are left
  out of the rows, unless the person ticks the box that names and adds them.
  Only options the imported rows use are added. A locked database gets none.
  An option whose name is there twice, on either side, is left out and listed,
  and never added.
- People and rows that are not there are left out and listed, instead of going
  to a new text column.
- Its columns, views and existing rows are not changed. The views of the file
  are not used.

The columns are matched again right before anything is written. If the result
is not the one in the preview, nothing is written and the preview shows the new
state. The same check runs before every row: when a column that is being filled
was renamed, deleted or changed its type, the import stops there and says how
many rows are left. This sees what has reached this device.

Missing options are added first, to the columns as they are stored at that
moment (`database.options.add`), so nothing else about the database is sent
back. If that fails, no row is written.

Importing the same file twice adds the rows twice.

## What is not carried over

- Roles, sharing, publication, history, comments, reactions, chats, content
  reviews.
- Who created or changed something and when. The importer becomes the author,
  so "created" and "updated" columns show the import. The original times are in
  the file only.
- Files that are neither shown in a body, a cover, nor in a folder.
- Values of `file` and `rollup` columns, which the application has no editor
  for. The columns are kept.
- Unfinished uploads.

## Trust and limits

The file is treated as hostile. Before anything is written the reader checks
archive paths, duplicate names, sizes, counts and nesting; ids; that every
parent comes before its children, which rules out cycles; that every block is
reachable from its page; and that every column, option and view has the shape
the application stores. Any of these refuses the whole file. Links other than
http, https, mailto and tel lose the link and keep the text.

Every body is also held against the content rules of the document editor, not
only against its names: which blocks and which formatting may be inside which.
A body that breaks them refuses the file, with the page and the rule in the
message.

Pages that a workspace already holds can break the same rules, because older
imports from Notion stored them so and the editor opens them all the same.
Those are put right by the **export**, which reads them from the workspace of
the person and not from a file: formatting that cannot stand together is left
out (a link is kept rather than the code style, like the Notion import does),
a missing first line is added, and a block that cannot be completed becomes
plain paragraphs in its place. Each is listed before the download. So a file
the application wrote always passes the check, and the check needs no
exceptions.

| Limit                           | Value  |
| ------------------------------- | ------ |
| Pages, folders, databases, rows | 5,000  |
| Attachments                     | 5,000  |
| Attachments, total              | 512 MB |
| `tsuzunowa.json`                | 64 MB  |
| One body, as sent to the server | 6 MB   |
| Depth of pages                  | 64     |

The export reads the text first and knows the size of every attachment before
it downloads one, so it stops there with the numbers when a limit is passed.

Each page, row and attachment is one request, and a server takes 100 requests a
minute from one device unless it is configured otherwise. The export waits as
long as the server says and goes on, so with that setting a thousand rows take
about ten minutes. [Page export](page-export.md) describes the wait.

## Permissions

An export goes through the same server check as every other export: a page the
person cannot read is not in the file. An import uses the normal mutations of
the person's own account, so it can do nothing the person could not do by hand,
and the menu is there for editors only.

## When something fails

Parts are written one node at a time: the node, its attachments, then its body.
A part that fails is listed with its name and reason and the rest goes on,
except below a page that could not be created. The list can be downloaded.
Nothing is deleted. Importing the same file again makes a second copy and never
touches the first.

## Moving pages out of a library

A library keeps pages on one computer, without a server. Moving a page from
there into a workspace uses the same file, but it is not an import: the library
gives its pages up afterwards, so the move has to end in exactly one of two
ways, "received" or "cancelled".

The desktop app hands the file over through
`window.tsuzunowaMoves` (`packages/ui/src/lib/transfer/moves.ts`). In a
browser there is no such object, and nothing of this shows. The ordinary import
is not affected. How the two apps find out whether a server takes pages is in
`tsuzunowa-handoff.md`.

1. **One screen before anything is written.** Where the pages go, who will be
   able to read them there, what will be different and in how many places, and
   the attachments the server does not take. Such an attachment stops the move
   here. Somebody who does not manage the space cannot see which groups and
   people it is shared with, and the screen says that instead of leaving them
   out.
2. **The note.** The destination, who each person of the file is here, and
   every id the move will create are noted before the first page is written.
   A library has nobody but its owner, who becomes the person moving the pages.
3. **Writing.** Ids are worked out from the number of the move, the workspace
   and the id in the file (`ids.ts`), so the same thing gets the same id every
   time. What is there already is skipped, and the server takes an id only
   once. The text of a page is the one thing that would double when it is sent
   twice, so for pages that may have been begun, the server is asked first.
   When it cannot answer, nothing is written until it can.
4. **Checking.** Once nothing is left to send, everything is read from the
   server again and compared: the pages, databases, rows and views, names and
   icons, columns and options, values, texts, and every byte of the
   attachments. Results of rollups that the person cannot read are not
   compared.
5. **Received.** Only when all of it is the same. The library then gets the new
   id of every page, database and row, so that links in what stays behind can
   be pointed here.

A move that was cut off goes on by itself the next time the workspace is open
in that app, for the account that began it. While the server is away it tries
again every half minute. Anything else that is missing is listed, with **Try
again** and **Cancel the move**.

Cancelling removes what was written. It works without the file, which the
library drops at once. When somebody else has put something into those pages in
the meantime, nothing is removed until that has been moved elsewhere. The
number of a cancelled move is never used again: devices remember what was
deleted, and the ids would be the same.

What somebody changes in the pages before the check is over shows up as a
difference, and the move does not end as received.

The check is one request for each page, row and attachment, so the limit of 100
requests a minute applies as it does to an export: a thousand pages take about
ten minutes. The window can be used meanwhile.

Links to pages that stay in the library become text, because nobody else can
open its address. Who can read the pages is decided by the destination alone.
Nothing of the library is compared with it or carried over.

## Later: picking the changes to bring in

The comparison screen for Notion pages (`notion-page-transfer-design.md`) could
take a Tsuzunowa file in place of the Notion page. What it would need:

- **An outline from a file.** The screen compares two `NotionPageOutline`
  values. The local side already builds one from blocks, and blocks are what
  this file holds, so the file side needs no new converter. It needs the
  references resolved as above first, or every link would show as a change.
- **Which page belongs to which.** `tsuzunowa.id` answers this for something
  imported before. In the other direction (a file made from an imported copy)
  the exported node carries it as `originId`.
- **Rows.** The screen compares bodies only. Columns and values need a
  comparison of their own, by column name and type.
- **A source without a connection.** The server side is built around a Notion
  connection, its approval and its journal. Applying a region to a local page
  is the reusable half; a file would be uploaded and kept for the length of the
  review instead of being fetched.
- **Three-way.** A file says what the source looked like once. Knowing which
  side changed needs the content at the time of the last import, which nothing
  keeps today.
