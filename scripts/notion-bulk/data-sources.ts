import { archiveDatabaseId, type RowsFile } from './notion-rows';
import type { NotionParent } from './plan';
import {
  notionFoldedIds,
  stem,
} from '../../packages/ui/src/lib/notion-import-html';

/**
 * A database with several tables is exported as one CSV each. Notion names
 * the database as the parent of a row, so a row read with its table is given
 * the table instead, under the ID its CSV carries. A table whose CSV cannot
 * be told is left as it was read.
 */
export function placeDataSources(
  csvPaths: Iterable<string>,
  notionRows?: RowsFile,
  notionParents?: ReadonlyMap<string, NotionParent>
) {
  const unchanged = { notionRows, notionParents };
  const sources = Object.entries(notionRows?.databases ?? {}).filter(
    ([, { database }]) => database
  );
  if (!notionRows || !sources.length) return unchanged;

  const own = new Set<string>();
  const byDatabase = new Map<string, Map<string, Set<string>>>();
  for (const path of csvPaths) {
    const id = archiveDatabaseId(path);
    if (!id) continue;
    own.add(id);
    const base = stem(path).replace(/_all$/i, '');
    // The name follows the IDs of what the table is in.
    const name = base
      .split('/')
      .at(-1)!
      .replace(/^.*[0-9a-f]{32}_/i, '')
      .replace(/[\s_-]*[0-9a-f-]{32,36}$/i, '')
      .normalize('NFC')
      .trim();
    for (const database of notionFoldedIds(base)) {
      const names = byDatabase.get(database) ?? new Map<string, Set<string>>();
      byDatabase.set(database, names);
      names.set(name, (names.get(name) ?? new Set()).add(id));
    }
  }

  const databases = { ...notionRows.databases };
  const parents = new Map(notionParents);
  for (const [id, source] of sources) {
    const name = source.name?.normalize('NFC').trim() ?? '';
    const named = [...(byDatabase.get(source.database!)?.get(name) ?? [])];
    // Two tables of one name would both claim the CSV.
    const alone =
      sources.filter(
        ([, other]) =>
          other.database === source.database &&
          (other.name?.normalize('NFC').trim() ?? '') === name
      ).length === 1;
    const csv = own.has(id)
      ? id
      : alone && named.length === 1 && !databases[named[0]!]?.rows.length
        ? named[0]!
        : undefined;
    if (!csv) continue;
    if (csv !== id) {
      delete databases[id];
      databases[csv] = source;
    }
    for (const row of source.rows) {
      const parent = parents.get(row.id);
      if (parent?.kind === 'database' && parent.parent === source.database)
        parents.set(row.id, { ...parent, parent: csv });
    }
  }
  return {
    notionRows: { ...notionRows, databases },
    notionParents: notionParents && parents,
  };
}
