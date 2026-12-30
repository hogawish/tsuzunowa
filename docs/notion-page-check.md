# Check one page of a Notion import

Use this when somebody says that an imported page looks wrong: its text is
missing, it is in the wrong place, or it shows a copy of a table. Give the
address of the page. The command shows what each source has for it, says what
differs, and writes the settings for the repairs that apply.

It changes nothing. The import and the newer plan are opened read only,
Tsuzunowa is only read, and Notion is not contacted. A person decides on each
repair and makes it with `repair-prepare` and `repair-apply`.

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
| Text, values or attachments differ otherwise        | None. The differences are listed so that they can be corrected by hand.                                                              |

The row a page belongs to is taken from the newer plan only when exactly one
row fits. Otherwise the candidates are listed with their addresses. Choose one
and run the command again with `--with=ADDRESS`. The same option names the
page for a row, or the parent for a page whose place is not known.

People's changes come first. A row that already has text gets no proposal.
`--append` proposes to add the text below it and keeps what is there. A page
that somebody moved is not proposed for another move.

After a repair, run the check again. It says so when the row has the text.
