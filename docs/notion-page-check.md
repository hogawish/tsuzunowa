# Check one page of a Notion import

Use this when somebody says that an imported page looks wrong: its text is
missing, it is in the wrong place, or it shows a copy of a table. Give the
address of the page. The command shows what each source has for it, says what
differs, and writes the settings for the repairs that apply.

The check changes nothing. The import and the newer plan are opened read only,
Tsuzunowa is only read, and Notion is not contacted. A person decides what to
do next. [Redo a page](#redo-a-page) brings the whole page over again at the
address it has. `repair-prepare` and `repair-apply` make the single repairs the
check proposes.

## Set up

Save a file such as `check.json` outside the repository:

```json
{
  "run": "/private/import/run.json",
  "proposed": "/private/newer-plan/output",
  "output": "/private/checks",
  "webUrl": "https://notes.example.com",
  "language": "en"
}
```

- `run` is the run file the import was applied with. Its output directory has
  to be kept, along with the ZIP: the repair commands read both.
- `proposed` is the output directory of a later plan of the export, made with
  the current importer. It is optional. Without it the command knows only what
  the import itself reported. Repairs that rely on it need the same ZIP, and a
  plan made without `--reuse-zip-checks`.
- `output` receives the result. It holds titles and text from the pages, so
  use a private directory.
- `webUrl` is the address people open, when it differs from the API.
- `language` is `en` or `ja`.

Set the migration credentials as for
[the bulk import](notion-bulk-zip.md). The account has to be the one in
the target of the run file.

## Check a page

```sh
npm run notion:check-page -w scripts -- /private/check.json "https://notes.example.com/WORKSPACE/PAGE"
```

The address can be that of a page, a database or a row in Tsuzunowa, or the
Notion address of a page. A row that came from the table alone has no Notion
ID, so use its Tsuzunowa address. Add `--offline` to leave Tsuzunowa out.

The result has these parts, and is also saved as `check.txt` in a directory
named after the page:

1. What was imported, and what the import reported about it.
2. What the newer plan makes of the same place in the export.
3. What Tsuzunowa has now, and whether people changed or moved it since.
4. The proposed repairs. Each says what it repairs, what it does not, and
   which commands to run next.
5. What needs a person, and what these tools do not repair.

Notion itself is not read. Open the link in the result and compare.

## What it proposes

| What is wrong                                       | Proposal                                                                                                                             |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| The text of a row is on a page outside its database | Copy the text into the row. Attachments, child pages and embedded databases become links to the page they are on, so keep that page. |
| A page or database is in the wrong place            | Move it to where the newer plan has it. Its address stays the same.                                                                  |
| A page shows a copy of a table                      | Show the original database instead. The copy is kept.                                                                                |
| Text, values or attachments differ otherwise        | None here. The differences are listed. [Redo the page](#redo-a-page).                                                                |

The row a page belongs to is taken from the newer plan only when exactly one
row fits. Otherwise the candidates are listed with their addresses. Choose one
and run the command again with `--with=ADDRESS`. The same option names the
page for a row, or the parent for a page whose place is not known.

People's changes come first. A row that already has text gets no proposal.
`--append` proposes to add the text below it and keeps what is there. A page
that somebody moved is not proposed for another move.

After a repair, run the check again. It says so when the row has the text.

## Redo a page

```sh
npm run notion:redo-page -w scripts -- /private/check.json "https://notes.example.com/WORKSPACE/PAGE"
```

It uses the same `check.json` and takes the same addresses. This first run
writes nothing to Tsuzunowa. It lists what it would add, move and replace, what
people changed since the import, and what it cannot bring over. The last line is
the command that does exactly that, with a number after `--approve=`. If the
page changes in the meantime, the number no longer fits and nothing is written.

What it brings over, for the page and the pages under it:

- the text, with links and embeds pointing at what is in Tsuzunowa
- attachments that are missing or have no contents
- child pages and databases that are missing, with their rows, views and
  attachments
- the title, and the values of a row in the columns and options that are there
- the place of a page or database, when `proposed` is a plan of the same ZIP

When the text of a row is on a page outside its database, everything goes into
the row: the text, attachments of its own and the child pages. The page it was
on stays. Use `--with=ADDRESS` when the command asks which row is meant.

Everything keeps its address. The blocks that stay the same keep their IDs, so
links to them still work.

### Where the contents come from

- With `proposed`, from that plan. It can be a later plan of the same ZIP, or
  a plan of another ZIP: export just this page from Notion, plan that ZIP, and
  give its output directory. Pages are then found by their Notion ID.
- Without it, from the import itself. This puts back what the import had.

The ZIP of the plan has to be kept, because attachments are read from it.

### Pages that people changed

The text, the title, each value and the place are compared with what the import
wrote. What somebody changed is left alone and shown next to what the export
has. An attachment that only such a text would show is not added either. Add
`--overwrite=ADDRESS` for each page where the export should win. A
page, database or file that somebody added to the text stays, at the end.

A page somebody put back by hand is not added a second time: a child with the
same name is reported instead.

### Pages that people removed

What somebody put in the trash stays there: a page, a database, a row or an
attachment, whether it came with the import or was added by this command. It is
listed as removed, and the rest is brought over.

Text that still has a place for it keeps that place, so that it shows again when
it is taken out of the trash. Text that has no place for it does not get one.
Links to it in a sentence are kept.

### Afterwards

The command reads everything again and says whether anything is left. What was
there before is saved in `output`, in a directory named after the page. There
is no command that puts it back. Use this command, not the check, to look at the
page again: the check compares with the import and reports what was redone as
people's changes.

`output` also holds `redone.json`, which notes what was added and written. Keep
it and keep using the same `output`: without it, a later run would take these
changes for somebody's edits, and could add a page twice. A run that stopped is
continued by running the command again.

### What it does not do

- It never deletes. A page that is no longer in the export stays.
- Rows of a database that is already there are not checked. Give the address of
  the row.
- It does not add columns or options, and leaves out a value that needs one.
- An image used as an icon is reported, not brought over.
