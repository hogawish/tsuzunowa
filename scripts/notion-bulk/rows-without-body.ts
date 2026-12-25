import {
  dir,
  notionId,
  stem,
} from '../../packages/ui/src/lib/notion-import-html';
import {
  inlineFolderStem,
  shortStem,
  type CollectionRow,
  type CsvTable,
} from '../../packages/ui/src/lib/notion-import-rows';

type Item = {
  path: string;
  kind: 'page' | 'database' | 'record';
  name: string;
  html?: string;
  row?: boolean;
  properties?: ReadonlyMap<string, unknown>;
};

export type RowsWithoutBody = { path: string; name: string; rows: string[] };
/** `pages` counts the pages that may hold the text of these rows. */
export type UndecidedRows = RowsWithoutBody & { pages: number };

const key = (text?: string) => (text ?? '').trim().normalize('NFC');
// A page without a title is exported as Untitled, its row as an empty cell.
const title = (text?: string) => key(text) || 'Untitled';

/** Every folder an export may keep the row pages of this database in. */
function rowFolders(path: string) {
  const full = stem(path);
  const short = shortStem(path);
  const id = notionId(full.replace(/_all$/i, ''));
  const inline = inlineFolderStem(path);
  // The CSV of a database without a name is "Untitled Database", its folder
  // is "Untitled".
  const names = [
    short,
    short.replace(/(^|\/)Untitled Database$/, '$1Untitled'),
  ];
  return [
    full,
    full.replace(/_all$/i, ''),
    // Where two databases of a folder share a name, Notion adds the first and
    // last four digits of the ID.
    ...names.flatMap((name) => [
      name,
      ...(id ? [`${name} ${id.slice(0, 4)}-${id.slice(-4)}`] : []),
    ]),
    ...(inline ? [inline] : []),
  ];
}

/**
 * The rows no page was joined to, in two lists that must not be confused:
 * those the export has no page for, and those whose page may be one of the
 * pages left over. The second list never says which page is which row's.
 */
export function rowsWithoutBody<T extends Item>(
  tables: readonly CsvTable<T>[],
  items: ReadonlyMap<string, T>,
  aliases: ReadonlyMap<string, T>,
  /** Pages held back, with the path of their database where it is known. */
  held: ReadonlyMap<string, string | undefined>,
  joined: (row: CollectionRow) => boolean
) {
  const pathsOf = new Map<T, string[]>();
  for (const [path, item] of aliases)
    pathsOf.set(item, [...(pathsOf.get(item) ?? []), path]);
  const placesOf = (item: T, ...paths: string[]) => [
    ...new Set([item.path, ...paths, ...(pathsOf.get(item) ?? [])]),
  ];

  const states = tables.map((table) => {
    const rows = table.rows
      .slice(1)
      .map((row, index) => ({ row, index, name: title(row.values[0]) }));
    return {
      table,
      columns: new Set((table.rows[0]?.values ?? []).map(key)),
      names: new Set(rows.map(({ name }) => name)),
      open: rows.filter(({ row }) => !joined(row)),
      /** Pages left over, by the row title they carry. */
      named: new Map<string, number>(),
      /** Pages left over whose title is that of no row. */
      unnamed: 0,
    };
  });
  type State = (typeof states)[number];
  const byPath = new Map(
    states.map((state) => [state.table.database.path, state])
  );
  const byFolder = new Map<string, Set<State>>();
  const byOpenName = new Map<string, Set<State>>();
  const add = (index: Map<string, Set<State>>, at: string, state: State) =>
    index.set(at, (index.get(at) ?? new Set()).add(state));
  for (const state of states) {
    const { path, database } = state.table;
    for (const place of placesOf(database, path))
      for (const folder of rowFolders(place)) add(byFolder, folder, state);
    for (const { name } of state.open) add(byOpenName, name, state);
  }

  // The properties a page lists are the columns of its database. A CSV that
  // holds one view may have fewer of them.
  const sameColumns = (page: T, { columns, table }: State) => {
    const names = new Set([...(page.properties?.keys() ?? [])].map(key));
    const first = key(table.rows[0]?.values[0]);
    return (
      [...names].every((name) => columns.has(name)) ||
      [...columns].every((name) => name === first || names.has(name))
    );
  };

  for (const page of items.values()) {
    if (page.kind !== 'page' || !page.html) continue;
    const known = byPath.get(held.get(page.path) ?? '');
    const owners = new Set(
      known
        ? [known]
        : placesOf(page).flatMap((path) => [
            ...(byFolder.get(dir(path).slice(0, -1)) ?? []),
          ])
    );
    const name = title(page.name);
    if (!owners.size) {
      if (!page.row && !held.has(page.path)) continue;
      for (const state of byOpenName.get(name) ?? [])
        if (sameColumns(page, state))
          state.named.set(name, (state.named.get(name) ?? 0) + 1);
      continue;
    }
    // A CSV writes a title that is a link, a date or a mention in its own
    // way, so the page's title may be that of no row.
    const unnamed = [...owners].every(({ names }) => !names.has(name));
    for (const state of owners)
      if (unnamed) state.unnamed++;
      else state.named.set(name, (state.named.get(name) ?? 0) + 1);
  }

  const missing: RowsWithoutBody[] = [];
  const undecided: UndecidedRows[] = [];
  for (const { table, open, named, unnamed } of states) {
    const { path, name } = table.database;
    const undecidable = open.filter(
      (row) => unnamed > 0 || named.has(row.name)
    );
    const list = (rows: typeof open) =>
      rows.map(
        ({ row, index }) => key(row.values[0]) || `Untitled (row ${index + 1})`
      );
    const without = list(open.filter((row) => !undecidable.includes(row)));
    const unsure = list(undecidable);
    if (without.length) missing.push({ path, name, rows: without });
    if (unsure.length) {
      const names = new Set(undecidable.map((row) => row.name));
      let pages = unnamed;
      for (const [title, count] of named) if (names.has(title)) pages += count;
      undecided.push({ path, name, rows: unsure, pages });
    }
  }
  return { missing, undecided };
}
