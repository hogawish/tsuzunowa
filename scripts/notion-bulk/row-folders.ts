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
    }
  return {
    byFolder: (page: T) =>
      new Set(
        placesOf(page).flatMap((path) => [
          ...(byFolder.get(dir(path).slice(0, -1)) ?? []),
        ])
      ),
    byId: (id: string): ReadonlySet<CsvTable<T>> => byId.get(id) ?? new Set(),
  };
}
