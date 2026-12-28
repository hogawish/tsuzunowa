import {
  dir,
  notionFoldedIds,
  notionId,
  stem,
} from '../../packages/ui/src/lib/notion-import-html';
import {
  inlineFolderStem,
  shortStem,
  type CsvTable,
} from '../../packages/ui/src/lib/notion-import-rows';

type Placed = { path: string; kind: 'page' | 'database' | 'record' };

/** Every folder an export may keep the row pages of this database in. */
function rowFolders(path: string) {
  const full = stem(path);
  const short = shortStem(path);
  const id = notionId(full.replace(/_all$/i, ''));
  const inline = inlineFolderStem(path);
  // A database with several tables writes one CSV each, as
  // "<database> <ID>_<table> <ID>.csv". The pages of its rows are in a folder
  // named after either of the two.
  const directory = dir(full);
  const folded = full
    .slice(directory.length)
    .replace(/_all$/i, '')
    .split(/(?<= [a-f\d]{32})_/i);
  const parts =
    folded.length > 1
      ? folded.flatMap((part) => {
          const id = notionId(part);
          const name = directory + part.replace(/ [a-f\d]{32}$/i, '');
          return id && name !== directory + part ? [{ name, id }] : [];
        })
      : [];
  // The CSV of a database without a name is "Untitled Database", its folder
  // is "Untitled".
  const unnamed = (name: string) =>
    name.replace(/(^|\/)Untitled Database$/, '$1Untitled');
  const names = [short, unnamed(short)];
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
    ...parts.flatMap(({ name, id }) =>
      [name, unnamed(name)].flatMap((name) => [
        name,
        `${name} ${id.slice(0, 4)}-${id.slice(-4)}`,
      ])
    ),
  ];
}

/** Which databases may own a page, by the folder the export keeps it in. */
export function rowFolderOwners<T extends Placed>(
  tables: readonly CsvTable<T>[],
  /** Where other exports of the same items keep them. */
  aliases: ReadonlyMap<string, T>
) {
  const pathsOf = new Map<T, string[]>();
  for (const [path, item] of aliases)
    pathsOf.set(item, [...(pathsOf.get(item) ?? []), path]);
  const placesOf = (item: T, ...paths: string[]) => [
    ...new Set([item.path, ...paths, ...(pathsOf.get(item) ?? [])]),
  ];
  const byFolder = new Map<string, Set<CsvTable<T>>>();
  const byId = new Map<string, Set<CsvTable<T>>>();
  const siblings = new Map<string, Set<CsvTable<T>>>();
  const holders = new Map<CsvTable<T>, Set<string>>();
  const add = (
    index: Map<string, Set<CsvTable<T>>>,
    at: string,
    table: CsvTable<T>
  ) => index.set(at, (index.get(at) ?? new Set()).add(table));
  for (const table of tables)
    for (const place of placesOf(table.database, table.path)) {
      for (const folder of rowFolders(place)) add(byFolder, folder, table);
      const base = stem(place).replace(/_all$/i, '');
      // A database that holds several tables is written into the name of each.
      for (const id of [notionId(base), ...notionFoldedIds(base)])
        if (id) add(byId, id, table);
      for (const id of notionFoldedIds(base)) {
        add(siblings, id, table);
        holders.set(table, (holders.get(table) ?? new Set()).add(id));
      }
    }
  // The folder may carry the name of another table of the same database.
  const widened = (table: CsvTable<T>) => [
    table,
    ...[...(holders.get(table) ?? [])].flatMap((id) => [
      ...(siblings.get(id) ?? []),
    ]),
  ];
  return {
    byFolder: (page: T) =>
      new Set(
        placesOf(page)
          .flatMap((path) => [...(byFolder.get(dir(path).slice(0, -1)) ?? [])])
          .flatMap(widened)
      ),
    byId: (id: string): ReadonlySet<CsvTable<T>> => byId.get(id) ?? new Set(),
  };
}
