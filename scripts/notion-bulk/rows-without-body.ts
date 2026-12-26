import type { rowFolderOwners } from './row-folders';
import type {
  CollectionRow,
  CsvTable,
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

/**
 * The rows no page was joined to, in two lists that must not be confused:
 * those the export has no page for, and those whose page may be one of the
 * pages left over. The second list never says which page is which row's.
 */
export function rowsWithoutBody<T extends Item>(
  tables: readonly CsvTable<T>[],
  items: ReadonlyMap<string, T>,
  owners: ReturnType<typeof rowFolderOwners<T>>,
  /** Pages held back, with the path of their database where it is known. */
  held: ReadonlyMap<string, string | undefined>,
  joined: (row: CollectionRow) => boolean
) {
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
  const stateOf = new Map(states.map((state) => [state.table, state]));
  const byOpenName = new Map<string, Set<State>>();
  for (const state of states)
    for (const { name } of state.open)
      byOpenName.set(name, (byOpenName.get(name) ?? new Set()).add(state));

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
    const places = known
      ? [known]
      : [...owners.byFolder(page)].map((table) => stateOf.get(table)!);
    const name = title(page.name);
    if (!places.length) {
      if (!page.row && !held.has(page.path)) continue;
      for (const state of byOpenName.get(name) ?? [])
        if (sameColumns(page, state))
          state.named.set(name, (state.named.get(name) ?? 0) + 1);
      continue;
    }
    // A CSV writes a title that is a link, a date or a mention in its own
    // way, so the page's title may be that of no row.
    const unnamed = places.every(({ names }) => !names.has(name));
    for (const state of places)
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
