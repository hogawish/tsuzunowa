import {
  cleanName,
  dir,
  localPath,
  notionFoldedIds,
  notionId,
  stem,
} from './notion-import-html';

export type CollectionRow = {
  values: string[];
  evidence?: CellEvidence[];
  notionId?: string;
};

export type Collection = {
  index: number;
  standalone: boolean;
  name: string;
  ownerId?: string;
  rows: CollectionRow[];
  widths: (number | undefined)[];
};

type Item = {
  path: string;
  kind: 'page' | 'database' | 'record';
  name?: string;
  collections?: Collection[];
  row?: boolean;
};

export type LinkedDatabaseDifference =
  | 'linked-db-row-owners'
  | 'linked-db-row-coverage'
  | 'linked-db-columns'
  | 'linked-db-row-values';

export type LinkedDatabaseProjection = {
  recordPaths: string[];
  /**
   * The source column each shown column stands for. Left out when the
   * exported columns could not be read against the database, and the view
   * then shows every column the database has.
   */
  columnIndices?: number[];
  restrictRecords: boolean;
};

// Reuse the source DB only when doing so preserves the exported selection.
// References come from confirmed row-body assignments in this archive.
export function matchLinkedDatabase<
  T extends Item & {
    parent?: string;
    columns?: string[];
    records?: string[];
    values?: string[];
  },
>(
  table: Collection,
  references: ReadonlyMap<CollectionRow, string>,
  items: ReadonlyMap<string, T>,
  preserveProjection = false
):
  | {
      database?: T;
      projection?: LinkedDatabaseProjection;
      code?: LinkedDatabaseDifference;
    }
  | undefined {
  const rows = table.rows.slice(1);
  const owners = new Set<string>();
  const viewed = new Set<string>();
  let referenced = 0;
  for (const row of rows) {
    const body = references.get(row);
    const parent = body ? items.get(body)?.parent : undefined;
    if (!body || !parent) continue;
    referenced++;
    owners.add(parent);
    viewed.add(body);
  }
  if (!referenced) return;
  if (referenced !== rows.length || owners.size !== 1)
    return { code: 'linked-db-row-owners' };
  const database = items.get([...owners][0]!);
  if (database?.kind !== 'database' || !database.records) return;
  const records = database.records;
  const fullCoverage =
    records.length === rows.length &&
    viewed.size === rows.length &&
    records.every((path) => viewed.has(path));
  const columns = table.rows[0]?.values ?? [];
  const sourceColumns = database.columns ?? [];
  const sameColumns =
    sourceColumns.length === columns.length &&
    sourceColumns.every((name, index) => name === columns[index]);
  const recordPaths = [...viewed];
  if (!preserveProjection) {
    if (!fullCoverage) return { code: 'linked-db-row-coverage' };
    return sameColumns ? { database } : { code: 'linked-db-columns' };
  }
  if (recordPaths.length !== rows.length)
    return { code: 'linked-db-row-coverage' };
  const sourceRecords = new Set(records);
  if (recordPaths.some((path) => !sourceRecords.has(path)))
    return { code: 'linked-db-row-coverage' };

  const normalizedSource = sourceColumns.map(normalized);
  const columnIndices = columns.map((name) => {
    const key = normalized(name);
    const index = normalizedSource.indexOf(key);
    return index === normalizedSource.lastIndexOf(key) ? index : -1;
  });
  if (
    columnIndices[0] !== 0 ||
    columnIndices.some((index) => index < 0) ||
    new Set(columnIndices).size !== columnIndices.length
  )
    return { code: 'linked-db-columns' };

  // A saved view uses live source values. Keep the exported copy if any
  // projected cell cannot be shown to agree with its source record.
  const sameValues = rows.every((row, index) => {
    const source = items.get(recordPaths[index]!)?.values;
    const cells = row.evidence;
    return (
      source &&
      cells?.length === columnIndices.length &&
      columnIndices.every(
        (column, offset) =>
          source[column] !== undefined &&
          matchesCell(normalized(source[column]), cells[offset]!)
      )
    );
  });
  if (!sameValues) return { code: 'linked-db-row-values' };
  if (
    fullCoverage &&
    sameColumns &&
    recordPaths.every((path, i) => path === records[i])
  ) {
    return { database };
  }
  return {
    database,
    projection: { recordPaths, columnIndices, restrictRecords: !fullCoverage },
  };
}

export type CsvTable<T extends Item> = {
  path: string;
  database: T;
  rows: CollectionRow[];
};

/**
 * Which test held a body back. The difference codes say how far the search
 * got; this says what stopped it, so the share each one carries can be
 * counted instead of guessed at.
 */
export type RowBodyHeldReason =
  /** Something else already claims this body. */
  | 'body-claimed-elsewhere'
  /** The links into the body do not all come from the proposed parent. */
  | 'structural-parent-disagrees'
  /** A table lists the body on a row Notion gave no ID. */
  | 'view-without-row-id'
  /** The CSV row the body names contradicts the values shown. */
  | 'marks-disagree'
  /** The database is known; no unique source row was confirmed. */
  | 'no-row-matched'
  /** The database is known; more than one of its rows could be. */
  | 'several-rows-matched'
  /** No database claims it, and no single table owns it either. */
  | 'no-owner-claim'
  /** Tables of different databases list it. */
  | 'several-owners'
  /** No owning database, and more than one table shows it. */
  | 'seen-by-several-tables'
  /** Another body was placed on the same row. */
  | 'row-taken-by-another-body'
  /** Placing it would make a page its own ancestor. */
  | 'cycle'
  /** A row page no table and no CSV ever mentioned. */
  | 'never-seen';

export type RowBodyDifference = {
  code:
    | 'row-body-owner-unconfirmed'
    | 'row-body-csv-row-unconfirmed'
    /** Placed on a row every mark on it contradicted. */
    | 'row-body-row-against-its-marks'
    /** Placed on the first of the rows left after the marks. */
    | 'row-body-row-chosen-by-order';
  path: string;
  databasePath?: string;
  reason?: RowBodyHeldReason;
};

type Claim<T extends Item> = {
  table: CsvTable<T>;
  row: CollectionRow;
  /** Rows that hold the very same values, so any of them serves as well. */
  equals?: readonly CollectionRow[];
};

type Sighting<T extends Item> = {
  source: T;
  table: Collection;
  row: CollectionRow;
  csv?: CsvTable<T>;
  hasIdentity: boolean;
};

const normalized = (value?: string) => (value ?? '').trim().normalize('NFC');

function group<K, V>(index: Map<K, V[]>, key: K, value: V) {
  const existing = index.get(key);
  if (existing) existing.push(value);
  else index.set(key, [value]);
}

// Keep the exported values intact. These keys are used only for matching.
type CellEvidence = { text: string; links?: string[]; href?: string };

function cellEvidence(cell: Element, source: string): CellEvidence {
  const copy = cell.querySelector('br')
    ? (cell.cloneNode(true) as Element)
    : cell;
  if (copy !== cell)
    copy.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
  const text = normalized(copy.textContent ?? '');
  if (cell.querySelector('.checkbox-on')) return { text: 'Yes' };
  if (cell.querySelector('.checkbox-off')) return { text: 'No' };
  const children = Array.from(cell.children);
  if (
    children.length &&
    children.every((child) =>
      child.matches('span.selected-value,span.user,span.person')
    )
  )
    return {
      text: children
        .map((child) => normalized(child.textContent ?? ''))
        .join(', '),
    };
  const anchors = Array.from(cell.querySelectorAll('a[href]'));
  const href =
    anchors.length === 1 && normalized(anchors[0]!.textContent ?? '') === text
      ? (anchors[0]!.getAttribute('href') ?? undefined)
      : undefined;
  const links = anchors.map((link) => {
    const href = link.getAttribute('href')!;
    const path = localPath(source, href);
    return path && /\.html?$/i.test(path) ? notionId(stem(path)) : undefined;
  });
  return links.length && links.every((id): id is string => !!id)
    ? { text, href, links: links.sort() }
    : { text, href };
}

// Compare IDs only within an already identified view. Published exports can
// use a custom HTTPS host. These URLs are never fetched or used as parents.
function urlPageId(value: string) {
  if (!/^https:\/\//i.test(value)) return;
  try {
    const url = new URL(value);
    return notionId(decodeURIComponent(url.pathname).replace(/\/$/, ''));
  } catch {
    return;
  }
}

function csvLinks(text: string) {
  const links = text.split(/,\s*/).map((part) => {
    const href = part.match(/\(([^()]*)\)$/)?.[1] ?? part;
    if (/^https:/i.test(href)) return urlPageId(href);
    try {
      const path = decodeURIComponent(href);
      if (/\.html?$/i.test(path)) return notionId(stem(path));
    } catch {
      return;
    }
  });
  return links.every(Boolean) ? links.sort() : undefined;
}

function matchesCell(csv: string, cell: CellEvidence) {
  const links = cell.links && csvLinks(csv);
  if (links) return JSON.stringify(links) === JSON.stringify(cell.links);
  if (cell.links && (!csv || /\.html?|https:\/\//i.test(csv))) return false;
  if (cell.href && /^https?:/i.test(cell.href) && /^https?:/i.test(csv))
    return cell.href === csv;
  return cell.text.replace(/\r\n?/g, '\n') === csv.replace(/\r\n?/g, '\n');
}

// Compare every visible CSV column, even when a view hides or reorders fields.
// Never break a tie using row order or a title alone.
function indexCsvRows(rows: CollectionRow[]) {
  const columns = (rows[0]?.values ?? []).map(normalized);
  const named = new Map<string, CollectionRow[]>();
  for (const row of rows.slice(1)) group(named, normalized(row.values[0]), row);
  return (
    table: Collection,
    row: CollectionRow,
    folderRow?: CollectionRow,
    linkedBody?: (href: string) => boolean
  ) => {
    const visible = (table.rows[0]?.values ?? []).map(normalized);
    if (
      columns.some((column) => !column) ||
      !columns[0] ||
      columns[0] === 'Body page' ||
      new Set(columns).size !== columns.length ||
      new Set(visible).size !== visible.length
    )
      return;
    const title = visible.indexOf(columns[0]);
    const evidence = row.evidence;
    if (title < 0 || !evidence) return;
    const name = normalized(row.values[title]);
    if (!name) return;
    const fields = visible.flatMap((column, i) => {
      const index = columns.indexOf(column);
      if (index <= 0 || !column || column === 'Body page') return [];
      return [
        {
          index,
          cell: evidence[i]!,
        },
      ];
    });
    if (!fields.some(({ cell }) => cell.text || cell.links?.length)) {
      const candidates = named.get(name);
      if (
        !folderRow ||
        candidates?.length !== 1 ||
        candidates[0] !== folderRow ||
        !evidence[title]?.href ||
        !linkedBody?.(evidence[title]!.href!)
      )
        return;
    }
    let match: CollectionRow | undefined;
    for (const candidate of named.get(name) ?? []) {
      if (
        !fields.every(
          ({ index, cell }) =>
            candidate.values[index] === undefined ||
            matchesCell(normalized(candidate.values[index]), cell)
        )
      )
        continue;
      // A shorter CSV row might also match. Its missing cells cannot break a tie.
      if (
        match ||
        fields.some(({ index }) => candidate.values[index] === undefined)
      )
        return;
      match = candidate;
    }
    return match;
  };
}

type FolderIndex<T extends Item> = {
  exact: ReadonlyMap<string, T | null>;
  shortened: ReadonlyMap<string, T | null>;
  folded: ReadonlyMap<string, ReadonlySet<T | null>>;
};

/**
 * One table from the two CSVs an export may write for a database. `X.csv`
 * holds what its first view showed and `X_all.csv` holds every row and column.
 * The view gives the order. What only the other file has follows it.
 */
export function wholeNotionTable(visible: string[][], all?: string[][]) {
  const [header, ...rows] = visible;
  const [allHeader, ...allRows] = all ?? [];
  if (!allHeader?.length) return visible;
  if (!header?.length) return all!;
  const keys = (names: readonly string[]) => {
    const seen = new Map<string, number>();
    return names.map((name) => {
      const key = name.trim().normalize('NFC');
      seen.set(key, (seen.get(key) ?? 0) + 1);
      return key + '\0' + seen.get(key);
    });
  };
  const allKeys = keys(allHeader);
  // Where each visible column is in the full table, or -1.
  const places = keys(header).map((key) => allKeys.indexOf(key));
  const shared = places.flatMap((place, index) =>
    place < 0 ? [] : [{ place, index }]
  );
  const extra = allKeys.flatMap((_, place) =>
    places.includes(place) ? [] : [place]
  );
  const left = new Set(allRows);
  const pairs = new Map<string[], string[]>();
  const pair = (
    fromView: (row: string[]) => string,
    fromAll: (row: string[]) => string,
    unique: boolean
  ) => {
    const group = (list: string[][], key: (row: string[]) => string) => {
      const groups = new Map<string, string[][]>();
      for (const row of list) {
        const value = key(row);
        if (value) groups.set(value, [...(groups.get(value) ?? []), row]);
      }
      return groups;
    };
    const candidates = group([...left], fromAll);
    const waiting = rows.filter((row) => !pairs.has(row));
    for (const [key, list] of group(waiting, fromView)) {
      const found = candidates.get(key) ?? [];
      if (unique && (list.length !== 1 || found.length !== 1)) continue;
      list.slice(0, found.length).forEach((row, index) => {
        pairs.set(row, found[index]!);
        left.delete(found[index]!);
      });
    }
  };
  if (shared.length)
    pair(
      (row) => JSON.stringify(shared.map(({ index }) => row[index] ?? '')),
      (row) => JSON.stringify(shared.map(({ place }) => row[place] ?? '')),
      false
    );
  // The files may word a value differently. One title left on both sides is
  // the same row, not a second one.
  if (places[0]! >= 0)
    pair(
      (row) => row[0]?.trim() ?? '',
      (row) => row[places[0]!]?.trim() ?? '',
      true
    );
  return [
    [...header, ...extra.map((place) => allHeader[place]!)],
    ...rows.map((row) => [
      ...header.map((_, index) => row[index] ?? ''),
      ...extra.map((place) => pairs.get(row)?.[place] ?? ''),
    ]),
    ...[...left].map((row) => [
      ...places.map((place) => row[place] ?? ''),
      ...extra.map((place) => row[place] ?? ''),
    ]),
  ];
}

export function folderIndex<T extends Item>(
  items: ReadonlyMap<string, T>,
  csvTables: readonly CsvTable<T>[],
  pathAliases?: ReadonlyMap<string, T>
): FolderIndex<T> {
  const exact = new Map<string, T | null>();
  const shortened = new Map<string, T | null>();
  for (const item of items.values()) {
    const full = stem(item.path);
    exact.set(full, exact.has(full) ? null : item);
    const short = shortStem(item.path);
    if (short === full) continue;
    // Where two items of a folder share a name, Notion adds the first and
    // last four digits of the ID to the folder of one of them.
    const id = notionId(full.replace(/_all$/i, ''));
    for (const name of [
      short,
      ...(id ? [`${short} ${id.slice(0, 4)}-${id.slice(-4)}`] : []),
    ])
      shortened.set(
        name,
        shortened.has(name) && shortened.get(name) !== item ? null : item
      );
  }
  const aliases = new Map(
    csvTables.map(({ path, database }) => [path, database])
  );
  for (const [path, item] of pathAliases ?? []) {
    if (!items.has(item.path)) continue;
    const mark = (index: Map<string, T | null>, key: string) =>
      index.set(key, index.has(key) && index.get(key) !== item ? null : item);
    mark(exact, stem(path));
    mark(shortened, shortStem(path));
    if (/\.csv$/i.test(path)) {
      mark(exact, notionCsvFolderStem(path));
      if (item.kind === 'database') aliases.set(path, item);
    }
  }
  // A CSV and its HTML companion are one database. Register aliases from
  // the actual CSV paths, then point them at the canonical database item.
  const folded = new Map<string, Set<T | null>>();
  for (const [path, database] of aliases) {
    const inline = inlineFolderStem(path);
    if (!inline) continue;
    const candidates = folded.get(inline) ?? new Set<T | null>();
    candidates.add(database);
    folded.set(inline, candidates);
  }
  for (const [path, candidates] of folded) {
    // An unfolded name is inferred from the export. It cannot overrule
    // a different database claiming the same exact or shortened folder.
    for (const index of [exact, shortened]) {
      if (index.has(path)) candidates.add(index.get(path)!);
    }
    exact.set(path, candidates.size === 1 ? [...candidates][0]! : null);
  }
  return { exact, shortened, folded };
}

/**
 * The page of each table, for a page and a table that have one ID and
 * different names. An export can hold several tables with that ID in different
 * folders. A page of the same name is the page of its own table, and one table
 * beside the page comes before the others. Where that leaves more than one,
 * the page is of none of them.
 */
export function databasePagesById<T extends { path: string; row?: boolean }>(
  tables: Iterable<string>,
  /** The page of the same name. Null where there are several. */
  named: (table: string) => T | null | undefined,
  withId: (id: string) => T | null | undefined
) {
  const byId = new Map<string, Map<string, string[]>>();
  for (const path of tables) {
    const place = notionCsvFolderStem(path);
    const id = notionId(place);
    if (!id) continue;
    // The filtered file and the _all file of one table are in one place.
    const places = byId.get(id) ?? new Map<string, string[]>();
    places.set(place, [...(places.get(place) ?? []), path]);
    byId.set(id, places);
  }
  const pages = new Map<string, T>();
  for (const [id, places] of byId) {
    const page = withId(id);
    if (!page || page.row) continue;
    const all = [...places.values()];
    if (all.some((paths) => paths.some((path) => named(path) === page)))
      continue;
    const beside = all.filter(([path]) => dir(path!) === dir(page.path));
    const possible = beside.length ? beside : all;
    if (possible.length !== 1) continue;
    for (const path of possible[0]!)
      if (named(path) === undefined) pages.set(path, page);
  }
  return pages;
}

/**
 * Folders of rows that neither a name nor an ID joins to their table, because
 * the page of the database is not in the export. A table beside the folder is
 * taken when both hold the same titles and nothing else there could be meant.
 * The result is where the page of each of these databases would have been.
 */
export function unnamedRowFolders<T extends Item & { name: string }>(
  items: ReadonlyMap<string, T>,
  csvTables: readonly CsvTable<T>[],
  pathAliases: ReadonlyMap<string, T>,
  mayOwn: (database: T, page: T) => boolean = () => true
) {
  const { exact, shortened } = folderIndex(items, csvTables, pathAliases);
  const pages = new Map<string, Set<T>>();
  const places = new Map<T, Set<string>>();
  for (const [path, item] of [...items, ...pathAliases]) {
    const parent = dir(path);
    if (item.kind === 'database')
      places.set(item, (places.get(item) ?? new Set()).add(parent));
    const folder = parent.slice(0, -1);
    if (item.kind === 'page' && folder)
      if (!exact.has(folder) && !shortened.has(folder))
        pages.set(folder, (pages.get(folder) ?? new Set()).add(item));
  }
  const count = (titles: string[]) => {
    const counts = new Map<string, number>();
    for (const title of titles)
      if (title) counts.set(title, (counts.get(title) ?? 0) + 1);
    return counts;
  };
  const total = (counts: ReadonlyMap<string, number>) =>
    [...counts.values()].reduce((sum, value) => sum + value, 0);
  // Only the tables beside a folder that have one of its titles are compared.
  const besideFolders = new Set([...pages.keys()].map(dir));
  const byTitle = new Map<string, Set<CsvTable<T>>>();
  const titlesOf = new Map<CsvTable<T>, Map<string, number>>();
  for (const table of csvTables) {
    const { path, database, rows } = table;
    const parents = new Set([dir(path), ...(places.get(database) ?? [])]);
    const beside = [...parents].filter((parent) => besideFolders.has(parent));
    if (!beside.length) continue;
    const titles = count(
      rows.slice(1).map(({ values }) => normalized(values[0]))
    );
    titlesOf.set(table, titles);
    for (const parent of beside)
      for (const title of titles.keys()) {
        const key = parent + '\0' + title;
        byTitle.set(key, (byTitle.get(key) ?? new Set()).add(table));
      }
  }
  // A database that already has a folder of rows is not given a second one.
  const settled = new Set<T>();
  for (const [path, item] of [...items, ...pathAliases]) {
    if (item.kind !== 'page') continue;
    const folder = dir(path).slice(0, -1);
    const owner = exact.get(folder) ?? shortened.get(folder);
    if (owner?.kind === 'database') settled.add(owner);
  }
  const found = new Map<T, string[]>();
  for (const [folder, inside] of pages) {
    const titles = count(
      [...inside].map(({ name }) =>
        name === 'Untitled' ? '' : normalized(name)
      )
    );
    const size = total(titles);
    const possible = new Map<T, boolean>();
    const seen = new Set<CsvTable<T>>();
    const compare = (table: CsvTable<T>) => {
      seen.add(table);
      const inTable = titlesOf.get(table)!;
      let same = 0;
      for (const [title, times] of titles)
        same += Math.min(times, inTable.get(title) ?? 0);
      // Half of the titles is enough to doubt another table, not to join one.
      if (same * 2 < size) return;
      // Notion writes a page for each row, so both sides have the same titles.
      // One in ten may be written differently in the page and the table.
      const fits =
        titles.size > 1 &&
        same * 10 >= size * 9 &&
        same * 10 >= total(inTable) * 9;
      possible.set(
        table.database,
        fits || possible.get(table.database) === true
      );
    };
    // Two databases that could be meant are as good as more of them.
    search: for (const title of titles.keys())
      for (const table of byTitle.get(dir(folder) + '\0' + title) ?? []) {
        if (!seen.has(table)) compare(table);
        if (possible.size > 1) break search;
      }
    const [only] = possible;
    if (possible.size !== 1 || !only![1] || settled.has(only![0])) continue;
    if (![...inside].every((page) => mayOwn(only![0], page))) continue;
    group(found, only![0], folder);
  }
  return new Map(
    [...found].flatMap(([database, folders]) =>
      folders.length === 1 ? [[folders[0]! + '.html', database] as const] : []
    )
  );
}

export function shortStem(path: string) {
  const base = stem(path);
  return /\.csv$/i.test(path)
    ? base.replace(/ [a-f\d]{32}(?:_all)?$/i, '')
    : base.replace(/ [a-f\d]{32}$/i, '');
}

/**
 * The folder a database written inside a page stores its rows in.
 *
 * Notion folds the owning block into such a database's file name, as
 * "<block> <blockId>_<name> <databaseId>.csv", but writes the row pages
 * under "<block>/<name>/". Neither the name nor the shortened name is
 * that folder, so without unfolding it the rows sit in a folder no
 * database owns and are kept as loose pages.
 */
export function inlineFolderStem(path: string) {
  if (!/\.csv$/i.test(path)) return undefined;
  const base = stem(path).replace(/_all$/i, '');
  if (!notionId(base)) return undefined;
  const directory = dir(base);
  const folded = base.slice(directory.length).split(/ [a-f\d]{32}_/i);
  if (folded.length < 2) return undefined;
  const own = folded.at(-1)!.replace(/ [a-f\d]{32}$/i, '');
  return directory + [...folded.slice(0, -1), own].join('/');
}

// Notion may export only the _all CSV while keeping the database ID in
// its subpage folder. Keep the ID as stronger ownership evidence.
export function notionCsvFolderStem(path: string) {
  const full = stem(path);
  const base = full.replace(/_all$/i, '');
  return /\.csv$/i.test(path) && notionId(base) ? base : full;
}

export function selectRowBodies<T extends Item>(
  items: ReadonlyMap<string, T>,
  csvTables: CsvTable<T>[],
  childPaths: ReadonlyMap<string, readonly string[]>,
  resolve: (source: string, reference: string) => T | null | undefined,
  folders: FolderIndex<T>,
  {
    pairByTitle = false,
    allowUnmarkedInlineChildren = false,
    pathAliases,
    resolveApiRow,
  }: {
    pairByTitle?: boolean;
    /** Where other exports of the same items keep them. A database and its
     * row pages may each be taken from a different one. */
    pathAliases?: ReadonlyMap<string, T>;
    allowUnmarkedInlineChildren?: boolean;
    resolveApiRow?: (
      body: T,
      difference: RowBodyDifference
    ) => Claim<T> | null | undefined;
  } = {}
) {
  const linked = new Set<string>();
  for (const targets of childPaths.values())
    for (const target of targets) linked.add(target);
  const folderBodies = new Map<string, T[]>();
  const csvById = new Map<string, CsvTable<T> | null>();
  const childrenOf = new Map<string, string[]>();
  for (const item of items.values()) {
    if (item.kind === 'page')
      group(folderBodies, dir(item.path) + '\0' + cleanName(item.path), item);
  }
  const tablePaths = new Map<T, string[]>();
  for (const [path, item] of pathAliases ?? []) {
    if (path === item.path || items.get(item.path) !== item) continue;
    if (item.kind === 'database') group(tablePaths, item, path);
    else if (item.kind === 'page')
      group(folderBodies, dir(path) + '\0' + cleanName(path), item);
  }
  for (const [parent, children] of childPaths) {
    if (items.get(parent)?.kind !== 'page') continue;
    for (const child of children)
      if (child !== parent) group(childrenOf, child, parent);
  }
  for (const table of csvTables) {
    const id = notionId(stem(table.path).replace(/_all$/i, ''));
    if (id) csvById.set(id, csvById.has(id) ? null : table);
  }

  const candidates = new Map<T, Claim<T>[]>();
  const mismatched = new Map<T, CsvTable<T>[]>();
  const sightings = new Map<T, Sighting<T>[]>();
  const contested = new Set<T>();
  const pageFor = (source: string, reference?: string) => {
    const item = reference ? resolve(source, reference) : undefined;
    return item?.kind === 'page' ? item : undefined;
  };
  const htmlTarget = (
    source: string,
    table: Collection,
    row: CollectionRow,
    titleColumn = 0
  ) => {
    const explicit = table.rows[0]?.values.indexOf('Body page') ?? -1;
    const options = [
      ...new Set(
        [
          pageFor(source, row.evidence?.[titleColumn]?.href),
          pageFor(source, row.evidence?.[explicit] && row.values[explicit]),
          pageFor(source, row.notionId),
        ].filter((item): item is T => !!item)
      ),
    ];
    if (
      options.length > 1 ||
      (options[0] &&
        row.notionId &&
        notionId(stem(options[0].path)) !== row.notionId)
    ) {
      for (const item of options) contested.add(item);
      return;
    }
    return options[0];
  };

  const inferred = new Map<T, Claim<T>>();
  for (const table of csvTables) {
    const { path, database, rows } = table;
    // A database's page and its CSV can have different names, and the folder
    // of its rows has the name of the page.
    const places = [
      ...new Set([path, database.path, ...(tablePaths.get(database) ?? [])]),
    ].map((path) => {
      const full = stem(path);
      const alternate = notionCsvFolderStem(path);
      const databaseId = notionId(alternate);
      // A database written inside a page keeps its rows under the unfolded
      // name, which is neither the file's name nor the shortened one.
      const unfolded = inlineFolderStem(path);
      return {
        full,
        useDirect:
          !folders.folded.has(full) || folders.exact.get(full) === database,
        alternate,
        useAlternate:
          alternate !== full &&
          !!databaseId &&
          csvById.get(databaseId) === table &&
          (!folders.exact.has(alternate) ||
            folders.exact.get(alternate) === database),
        unfolded,
        useUnfolded: !!unfolded && folders.exact.get(unfolded) === database,
        short: shortStem(path),
      };
    });
    const inFolders = (
      name: string,
      folder: (place: (typeof places)[number]) => string | false | undefined
    ) => [
      ...new Set(
        places.flatMap((place) => {
          const path = folder(place);
          return path ? (folderBodies.get(path + '/\0' + name) ?? []) : [];
        })
      ),
    ];
    const columns = rows[0]?.values ?? [];
    const bodyColumn = columns.indexOf('Body page');
    const companion = database.collections?.find(
      (view) =>
        view.standalone &&
        !!columns[0] &&
        view.rows[0]?.values[0] === columns[0]
    );
    const named = new Map<string, CollectionRow[]>();
    const names = new Map<string, number>();
    for (const row of companion?.rows.slice(1) ?? [])
      group(named, normalized(row.values[0]), row);
    // A title that repeats used to end the search for the row's body, and
    // titles repeat often. The table exported beside the CSV holds the same
    // rows in the same words, written by the same export, so the columns
    // either of them also shows separate what the title does not. A CSV row
    // takes the table row it alone fits, and only where that row fits it
    // alone in return, so no body is claimed by two rows.
    const byCells = new Map<CollectionRow, CollectionRow>();
    if (companion) {
      const visible = (companion.rows[0]?.values ?? []).map(normalized);
      const fits = (csv: CollectionRow, shown: CollectionRow) =>
        !!shown.evidence &&
        columns.every((column, index) => {
          const header = normalized(column);
          const position = visible.indexOf(header);
          return (
            header === 'Body page' ||
            position < 0 ||
            position !== visible.lastIndexOf(header) ||
            (shown.evidence?.[position] !== undefined &&
              csv.values[index] !== undefined &&
              matchesCell(
                normalized(csv.values[index]!),
                shown.evidence![position]!
              ))
          );
        });
      const sharingName = new Map<string, CollectionRow[]>();
      for (const row of rows.slice(1))
        group(sharingName, normalized(row.values[0]), row);
      for (const [name, sharing] of sharingName) {
        const shown = named.get(name);
        if (!shown || (sharing.length === 1 && shown.length === 1)) continue;
        for (const row of sharing) {
          const only = shown.filter((candidate) => fits(row, candidate));
          if (only.length !== 1) continue;
          const back = sharing.filter((other) => fits(other, only[0]!));
          if (back.length === 1) byCells.set(row, only[0]!);
        }
      }
    }
    for (const row of rows.slice(1)) {
      const name = normalized(row.values[0]);
      names.set(name, (names.get(name) ?? 0) + 1);
    }
    for (const row of rows.slice(1)) {
      const name = normalized(row.values[0]);
      const direct = inFolders(name, (place) => place.useDirect && place.full);
      const alternateBodies = inFolders(
        name,
        (place) => place.useAlternate && place.alternate
      );
      const unfoldedBodies = inFolders(
        name,
        (place) => place.useUnfolded && place.unfolded
      );
      const inFolder = [
        ...new Set([...direct, ...alternateBodies, ...unfoldedBodies]),
      ];
      const folderBody = inFolder.length === 1 ? inFolder[0] : undefined;
      if (
        inFolder.length > 1 &&
        (alternateBodies.length || (unfoldedBodies.length && direct.length))
      )
        for (const body of inFolder) contested.add(body);
      const namedRows = named.get(name);
      const companionRow =
        companion && name && names.get(name) === 1 && namedRows?.length === 1
          ? namedRows[0]
          : byCells.get(row);
      const explicit = row.values[bodyColumn];
      if (
        !explicit &&
        !inFolder.length &&
        !namedRows &&
        name &&
        names.get(name) === 1
      ) {
        const group = inFolders(
          name,
          ({ short, full }) =>
            short !== full &&
            !folders.exact.has(short) &&
            folders.shortened.get(short) === database &&
            short
        );
        const body = group.length === 1 ? group[0] : undefined;
        if (
          body &&
          !linked.has(body.path) &&
          !body.collections?.some((view) => view.standalone)
        )
          inferred.set(body, { table, row });
      }
      const reference = explicit
        ? pageFor(path, explicit)
        : companion && companionRow
          ? htmlTarget(database.path, companion, companionRow)
          : undefined;
      if (reference && folderBody && reference !== folderBody) {
        contested.add(reference);
        contested.add(folderBody);
        continue;
      }
      const matched = reference ?? folderBody;
      if (!explicit && reference && companion && companionRow?.evidence) {
        const visible = (companion.rows[0]?.values ?? []).map(normalized);
        const disagrees = columns.some((column, index) => {
          const name = normalized(column);
          const position = visible.indexOf(name);
          return (
            name !== 'Body page' &&
            position >= 0 &&
            position === visible.lastIndexOf(name) &&
            (row.values[index] === undefined ||
              !matchesCell(
                normalized(row.values[index]),
                companionRow.evidence![position]!
              ))
          );
        });
        if (disagrees) {
          group(mismatched, reference, table);
          continue;
        }
      }
      if (!explicit && reference && !companionRow?.evidence && !folderBody) {
        group(mismatched, reference, table);
        continue;
      }
      if (matched) group(candidates, matched, { table, row });
    }
  }

  for (const source of items.values()) {
    if (source.kind !== 'page') continue;
    for (const table of source.collections ?? []) {
      const csv = table.ownerId
        ? (csvById.get(table.ownerId) ?? undefined)
        : undefined;
      for (const row of table.rows.slice(1)) {
        const name = csv?.rows[0]?.values[0];
        const titleColumn = name
          ? table.rows[0]!.values.map(normalized).indexOf(normalized(name))
          : 0;
        const body = htmlTarget(source.path, table, row, titleColumn);
        if (!body) continue;
        if (body === source || source.path.startsWith(stem(body.path) + '/')) {
          contested.add(body);
          continue;
        }
        if (table.ownerId && csvById.get(table.ownerId) === null)
          contested.add(body);
        group(sightings, body, {
          source,
          table,
          row,
          csv,
          hasIdentity: !!row.notionId,
        });
      }
    }
  }

  const csvIndexes = new Map<CsvTable<T>, ReturnType<typeof indexCsvRows>>();
  const assignments = new Map<
    T,
    { row: CollectionRow; parent: string; csv?: CsvTable<T> }
  >();
  const held = new Map<string, RowBodyDifference>();
  const inlineAssignments: T[] = [];
  const defer = (
    body: T,
    csv: CsvTable<T> | undefined,
    reason: RowBodyHeldReason
  ) => {
    held.set(body.path, {
      code: csv ? 'row-body-csv-row-unconfirmed' : 'row-body-owner-unconfirmed',
      path: body.path,
      ...(csv && { databasePath: csv.database.path }),
      reason,
    });
  };
  const structuralAgrees = (body: T, proposed: string) =>
    (childrenOf.get(body.path) ?? []).every((parent) => parent === proposed);
  for (const body of new Set([
    ...candidates.keys(),
    ...mismatched.keys(),
    ...sightings.keys(),
    ...contested,
  ])) {
    const csvClaims = candidates.get(body) ?? [];
    const observed = sightings.get(body) ?? [];
    const owners = new Set([
      ...csvClaims.map(({ table }) => table),
      ...(mismatched.get(body) ?? []),
    ]);
    for (const view of observed)
      if (view.hasIdentity && view.csv) owners.add(view.csv);
    // A table that names no database only shows the row. Its folder says
    // where the row is kept.
    const stored =
      !owners.size && observed.every((view) => view.hasIdentity && !view.csv)
        ? inferred.get(body)
        : undefined;
    if (stored) owners.add(stored.table);
    if (owners.size === 1) {
      const owner = [...owners][0]!;
      const blocked = contested.has(body)
        ? ('body-claimed-elsewhere' as const)
        : !structuralAgrees(body, owner.database.path)
          ? ('structural-parent-disagrees' as const)
          : observed.some((view) => !view.hasIdentity)
            ? ('view-without-row-id' as const)
            : undefined;
      if (blocked) {
        defer(body, undefined, blocked);
        continue;
      }
      // Notion writes every view of a database as its own table, each
      // carrying the database's id, so one body is commonly listed by
      // several of them. That is the same database saying the same thing
      // twice, not two claims on the body: the views mirror the rows, they
      // do not own them. A view that cannot identify a CSV row supplies
      // no row claim. Every confirmed match must still identify the same
      // single source row.
      const ownedViews = observed.filter(
        (view) => view.csv === owner && view.hasIdentity
      );
      if (mismatched.has(body)) {
        defer(body, owner, 'marks-disagree');
        continue;
      }
      let lookup = csvIndexes.get(owner);
      if (!lookup) {
        lookup = indexCsvRows(owner.rows);
        csvIndexes.set(owner, lookup);
      }
      const matched = new Set(csvClaims.map(({ row }) => row));
      if (stored) matched.add(stored.row);
      for (const view of ownedViews) {
        // With no populated supporting field, require the folder claim
        // and a title link to the same identified body as the row ID.
        const folder = inferred.get(body);
        const row = lookup(
          view.table,
          view.row,
          folder?.table === owner &&
            observed.length === 1 &&
            view.row.notionId === notionId(stem(body.path))
            ? folder.row
            : undefined,
          (href) => localPath(view.source.path, href) === body.path
        );
        if (row) matched.add(row);
      }
      if (matched.size !== 1) {
        defer(
          body,
          owner,
          matched.size ? 'several-rows-matched' : 'no-row-matched'
        );
        continue;
      }
      assignments.set(body, {
        row: [...matched][0]!,
        parent: owner.database.path,
        csv: owner,
      });
    } else if (
      owners.size === 0 &&
      !contested.has(body) &&
      observed.length === 1 &&
      (observed[0]!.hasIdentity ||
        observed[0]!.table.standalone ||
        // Older browser imports supported a title link to a direct child
        // without Notion row IDs. It can own that child, but never create a
        // linked view: references below still require a confirmed row ID.
        (allowUnmarkedInlineChildren &&
          !observed[0]!.table.ownerId &&
          !body.row &&
          dir(body.path) === stem(observed[0]!.source.path) + '/')) &&
      structuralAgrees(body, observed[0]!.source.path)
    ) {
      const { row, source } = observed[0]!;
      assignments.set(body, { row, parent: source.path });
      inlineAssignments.push(body);
    } else {
      defer(
        body,
        undefined,
        owners.size > 1
          ? 'several-owners'
          : contested.has(body)
            ? 'body-claimed-elsewhere'
            : observed.length > 1
              ? 'seen-by-several-tables'
              : 'no-owner-claim'
      );
    }
  }

  // A shortened folder may only fill an unclaimed row. A weak match
  // must not cancel an assignment already supported by a view or link.
  const reserved = new Set([...assignments.values()].map(({ row }) => row));
  for (const [body, claim] of inferred) {
    if (
      reserved.has(claim.row) ||
      candidates.has(body) ||
      mismatched.has(body) ||
      sightings.has(body) ||
      contested.has(body)
    )
      continue;
    assignments.set(body, {
      row: claim.row,
      parent: claim.table.database.path,
      csv: claim.table,
    });
  }
  for (const body of items.values()) {
    if (
      body.kind === 'page' &&
      body.row &&
      !assignments.has(body) &&
      !held.has(body.path)
    )
      defer(body, undefined, 'never-seen');
  }
  const claimedRows = new Set([...assignments.values()].map(({ row }) => row));
  const apiBound: T[] = [];
  const checkedByApi = new Set<string>();
  const apiCandidates = new Map(resolveApiRow ? held : []);
  // A lone HTML sighting can own a body provisionally. A harvested row
  // identity and a unique CSV match can establish the canonical owner.
  if (resolveApiRow) {
    for (const { path } of inlineAssignments)
      apiCandidates.set(path, { path, code: 'row-body-owner-unconfirmed' });
  }
  for (const [path, difference] of apiCandidates) {
    const body = items.get(path);
    if (!body || !resolveApiRow) continue;
    const claim = resolveApiRow(body, difference);
    if (claim !== undefined) checkedByApi.add(path);
    if (!claim || !structuralAgrees(body, claim.table.database.path)) continue;
    const row = [claim.row, ...(claim.equals ?? [])].find(
      (row) => !claimedRows.has(row)
    );
    if (!row) continue;
    assignments.set(body, {
      row,
      parent: claim.table.database.path,
      csv: claim.table,
    });
    claimedRows.add(row);
    held.delete(path);
    apiBound.push(body);
  }
  // A title is the weakest evidence there is, so it may only fill a row of
  // the database the archive already named as this body's owner, and only
  // when exactly one unclaimed row and one waiting body carry that title.
  // Anything repeated stays apart: a wrong row would also give the body the
  // wrong field values, which is worse than leaving the page where it is.
  const titled: T[] = [];
  const tableOf = new Map(
    csvTables.map((table) => [table.database.path, table])
  );
  const waiting = new Map<string, T[]>();
  for (const [path, difference] of pairByTitle ? held : []) {
    const body = items.get(path);
    if (checkedByApi.has(path) || !difference.databasePath || !body?.name)
      continue;
    if (contested.has(body) || mismatched.has(body)) continue;
    group(waiting, difference.databasePath + '\0' + body.name, body);
  }
  for (const [key, named] of waiting) {
    const body = named.length === 1 ? named[0]! : undefined;
    const table = tableOf.get(key.slice(0, key.indexOf('\0')));
    if (!body || !table) continue;
    const rows = table.rows
      .slice(1)
      .filter((row) => row.values[0] === body.name && !claimedRows.has(row));
    if (rows.length !== 1) continue;
    assignments.set(body, {
      row: rows[0]!,
      parent: table.database.path,
      csv: table,
    });
    claimedRows.add(rows[0]!);
    held.delete(body.path);
    titled.push(body);
  }
  const assignedByRow = new Map<CollectionRow, T[]>();
  for (const [body, { row }] of assignments) group(assignedByRow, row, body);
  for (const assigned of assignedByRow.values()) {
    if (assigned.length < 2) continue;
    for (const body of assigned) {
      defer(body, assignments.get(body)?.csv, 'row-taken-by-another-body');
      assignments.delete(body);
    }
  }

  function parentOf(path: string) {
    const item = items.get(path);
    const attached = item && assignments.get(item);
    if (attached) return attached.parent;
    const structural = childrenOf.get(path);
    if (structural?.length === 1) return structural[0];
    const owner = exactFolderParent(path, folders);
    if (owner?.kind !== 'database') return owner?.path;
  }
  const cyclic = cyclicPaths(
    Array.from(assignments.keys(), (body) => body.path),
    parentOf
  );
  const bodies = new Map<CollectionRow, T>();
  const references = new Map<CollectionRow, string>();
  for (const [body, assignment] of assignments) {
    if (cyclic.has(body.path)) {
      defer(body, undefined, 'cycle');
      continue;
    }
    bodies.set(assignment.row, body);
    for (const view of sightings.get(body) ?? []) {
      if (view.hasIdentity && view.row !== assignment.row)
        references.set(view.row, body.path);
    }
  }
  return {
    bodies,
    references,
    titled: titled.filter((body) => !cyclic.has(body.path)).length,
    notionBound: apiBound.filter(
      (body) => assignments.has(body) && !cyclic.has(body.path)
    ).length,
    differences: [...held.values()].sort((a, b) =>
      a.path.localeCompare(b.path)
    ),
  };
}

export function cyclicPaths(
  paths: Iterable<string>,
  parentOf: (path: string) => string | undefined
) {
  const checked = new Set<string>();
  const cyclic = new Set<string>();
  for (const first of paths) {
    const chain = new Map<string, number>();
    let path: string | undefined = first;
    while (path && !checked.has(path) && !chain.has(path)) {
      chain.set(path, chain.size);
      path = parentOf(path);
    }
    if (path && chain.has(path)) {
      const start = chain.get(path)!;
      for (const [entry, index] of chain) if (index >= start) cyclic.add(entry);
    }
    for (const entry of chain.keys()) checked.add(entry);
  }
  return cyclic;
}

export function exactFolderParent<T extends Item>(
  path: string,
  folders: FolderIndex<T>
) {
  for (let prefix = dir(path); prefix; prefix = dir(prefix.slice(0, -1))) {
    const key = prefix.slice(0, -1);
    // A closer ambiguous or ID-less folder must not be skipped for a distant ancestor.
    if (folders.exact.has(key)) {
      const owner = folders.exact.get(key);
      return owner?.path === path ? undefined : owner;
    }
    if (folders.shortened.has(key))
      return folders.shortened.get(key) === null ? null : undefined;
  }
}

// A view shows one database. The archive says which: a database owns the
// folder its row pages are stored in, and that placement is fixed when the
// export is written, so it survives a row-body assignment that stays
// unconfirmed. Naming the database is a separate question from saying which
// record each row is, and only the first is answered here.
export type LinkedDatabaseOwner<T> = {
  kind: 'database' | 'spread' | 'ambiguous' | 'conflict' | 'untraced';
  database?: T;
  databasePath?: string;
  /**
   * Each place the rows are stored, when they are stored in more than one.
   * A folder name may hold a space, so these are never joined into one.
   */
  spreadPaths?: string[];
  /** The table carried a column the database has no place for. */
  extraColumns?: boolean;
  /** Exact folder name, or a name Notion shortened when it wrote the export. */
  match?: 'exact' | 'shortened';
  rows: number;
  /** Rows whose own body link could be confirmed as theirs. */
  traced: number;
  /** Rows whose confirmed link reached a database. */
  resolved: number;
  /**
   * The body page each resolved row reached, in the order the table lists
   * its rows. Present only when every row resolves to a distinct page.
   * The caller must still confirm these pages became records in the
   * selected database before using them as a view restriction.
   */
  recordPaths?: string[];
  /** All rows identify the same source ID, but the archive has no such DB. */
  missingSourceId?: string;
  /** At least one identified row uses an unfolded inline database folder. */
  foldedFolder?: boolean;
};

// Only the folder a row page sits in directly. An ancestor further up owns
// the pages between, not this row, and claiming it would attach the view to
// the wrong database.
function viewFolderOwner<T extends Item>(
  path: string,
  folders: FolderIndex<T>,
  confirmedOwner?: T
) {
  const key = dir(path).slice(0, -1);
  if (!key) return {};
  if (folders.exact.has(key)) {
    const owner = folders.exact.get(key);
    // When a folded alias collides, an independently confirmed record
    // owner may resolve the folder. The alias alone must never choose it.
    if (
      !owner &&
      confirmedOwner?.kind === 'database' &&
      folders.folded.get(key)?.has(confirmedOwner)
    )
      return { owner: confirmedOwner, match: 'shortened' as const };
    return owner ? { owner, match: 'exact' as const } : { ambiguous: true };
  }
  if (notionId(key) && folders.exact.has(key + '_all')) {
    const owner = folders.exact.get(key + '_all');
    if (!owner) return { ambiguous: true };
    if (notionCsvFolderStem(owner.path) === key)
      return { owner, match: 'exact' as const };
  }
  // Notion shortens a long name when it writes the folder. Accept it only
  // when one database can own it.
  if (folders.shortened.has(key)) {
    const owner = folders.shortened.get(key);
    return owner ? { owner, match: 'shortened' as const } : { ambiguous: true };
  }
  return {};
}

export function linkedDatabaseOwner<
  T extends Item & { parent?: string; columns?: string[] },
>(
  table: Collection,
  source: string,
  items: ReadonlyMap<string, T>,
  folders: FolderIndex<T>,
  references?: ReadonlyMap<CollectionRow, string>,
  declared?: T,
  apiOwners?: ReadonlyMap<string, T | null>,
  archiveOwners?: ReadonlyMap<string, T | null>,
  archiveBodies?: ReadonlyMap<string, T | null>
): LinkedDatabaseOwner<T> {
  const rows = table.rows.slice(1);
  const columns = table.rows[0]?.values ?? [];
  const bodyColumn = columns.indexOf('Body page');
  const owners = new Set<T>();
  const spread = new Set<string>();
  let traced = 0;
  let resolved = 0;
  let ambiguous = false;
  let conflict = false;
  let foldedFolder = false;
  let match: 'exact' | 'shortened' | undefined;
  // Every row's confirmed owner counts, including rows this pass cannot
  // trace. A row with no link of its own still says which database it
  // belongs to when its body was assigned.
  const confirmed = new Set<string>();
  const confirmedRows = new Set<CollectionRow>();
  // The page each row was shown to be, so a table whose rows all resolved
  // can be restored as those rows instead of as its database whole.
  const resolvedBodies = new Map<CollectionRow, string>();
  const absentSourceIds = new Map<CollectionRow, string>();
  for (const row of rows) {
    const assigned = references?.get(row);
    const parent = assigned ? items.get(assigned)?.parent : undefined;
    if (parent) {
      confirmed.add(parent);
      confirmedRows.add(row);
    }
    const apiOwner = row.notionId ? apiOwners?.get(row.notionId) : undefined;
    if (apiOwner === null) ambiguous = true;
    else if (apiOwner) {
      confirmed.add(apiOwner.path);
      confirmedRows.add(row);
    }
  }
  for (const row of rows) {
    // A first cell that is one link may be the row's own page or a relation
    // to someone else's. Take it as the row's own only where the row ID or
    // an explicit Body page column says so.
    const explicit =
      bodyColumn >= 0 &&
      bodyColumn === columns.lastIndexOf('Body page') &&
      row.evidence?.[bodyColumn]
        ? row.evidence[bodyColumn]?.href || row.values[bodyColumn]
        : undefined;
    const titleColumn = declared?.columns?.[0]
      ? columns.indexOf(declared.columns[0])
      : 0;
    const href = explicit || row.evidence?.[titleColumn]?.href;
    const path = href ? localPath(source, href) : null;
    const linkId = path
      ? notionId(stem(path))
      : href
        ? linkedNotionId(href)
        : undefined;
    const byId = row.notionId ? archiveBodies?.get(row.notionId) : undefined;
    // A row with an empty title is written as a link to the database's own
    // page, not to a page of its own, and that page is absent from an export
    // whose database is a CSV. The link names no row, so it is not evidence
    // that this row belongs to another database: reading it as a conflict
    // refuses the whole table over rows that were only left untitled.
    if (
      !explicit &&
      declared?.kind === 'database' &&
      table.ownerId &&
      notionId(stem(declared.path).replace(/_all$/i, '')) === table.ownerId &&
      linkId === table.ownerId &&
      byId === undefined &&
      !references?.has(row) &&
      (!row.values[titleColumn]?.trim() ||
        /^(?:untitled|無題)$/i.test(row.values[titleColumn]!.trim())) &&
      !(path && items.has(path))
    )
      continue;
    if (row.notionId && linkId && row.notionId !== linkId) {
      if (
        (path && folders.folded.has(dir(path).slice(0, -1))) ||
        (byId && folders.folded.has(dir(byId.path).slice(0, -1)))
      )
        foldedFolder = true;
      conflict = true;
      continue;
    }
    // A confirmed assignment has already turned the body into a record, so
    // the kind says whether the row matched, not where the archive put it.
    if (byId === null) ambiguous = true;
    const body = (path ? items.get(path) : undefined) ?? byId;
    const bodyPath = body?.path ?? path;
    if (
      !bodyPath ||
      body?.kind === 'database' ||
      !/\.(html?|md)$/i.test(bodyPath)
    )
      continue;
    const target = notionId(stem(bodyPath));
    if (row.notionId && target && row.notionId !== target) {
      // The row names one page and the cell links to another.
      if (folders.folded.has(dir(bodyPath).slice(0, -1))) foldedFolder = true;
      conflict = true;
      continue;
    }
    if (!explicit && !(row.notionId && target === row.notionId)) continue;
    traced++;
    const folder = dir(bodyPath).slice(0, -1);
    if (folders.folded.has(folder)) foldedFolder = true;
    const folderId = notionId(folder);
    const foldedId = notionFoldedIds(stem(bodyPath)).at(-1);
    const known = foldedId ?? folderId;
    const namedOwner = known ? archiveOwners?.get(known) : undefined;
    if (namedOwner === null) {
      ambiguous = true;
      continue;
    }
    const assigned = references?.get(row);
    const assignedParent = assigned ? items.get(assigned)?.parent : undefined;
    const assignedOwner = assignedParent
      ? items.get(assignedParent)
      : undefined;
    const apiOwner = row.notionId ? apiOwners?.get(row.notionId) : undefined;
    const confirmedOwner =
      apiOwner === null ||
      (assignedOwner && apiOwner && assignedOwner !== apiOwner)
        ? undefined
        : (apiOwner ?? assignedOwner);
    const found =
      namedOwner?.kind === 'database'
        ? { owner: namedOwner, match: 'exact' as const, ambiguous: false }
        : foldedId && foldedId !== folderId
          ? { owner: undefined, match: undefined, ambiguous: false }
          : viewFolderOwner(bodyPath, folders, confirmedOwner);
    if (found.ambiguous) {
      ambiguous = true;
      continue;
    }
    if (found.owner?.kind !== 'database') {
      if (known && !found.owner && archiveOwners && !archiveOwners.has(known))
        absentSourceIds.set(row, known);
      continue;
    }
    if (!body && (found.match !== 'exact' || !known)) {
      ambiguous = true;
      continue;
    }
    resolved++;
    confirmedRows.add(row);
    owners.add(found.owner);
    match = found.match;
    spread.add(dir(bodyPath));
    resolvedBodies.set(row, bodyPath);
  }
  const counted = {
    rows: rows.length,
    traced,
    resolved,
    ...(foldedFolder && { foldedFolder: true }),
  };
  if (owners.size > 1)
    return { kind: 'spread', ...counted, spreadPaths: [...spread] };
  const [fromFolders] = owners;
  const [confirmedPath] = confirmed;
  const fromReferences =
    confirmed.size === 1 && confirmedPath
      ? items.get(confirmedPath)
      : undefined;
  const database = fromFolders ?? fromReferences ?? declared;
  if (confirmed.size > 1 || (declared && database && declared !== database))
    return { kind: 'conflict', ...counted };
  if (database && [...confirmed].some((path) => path !== database.path))
    return { kind: 'conflict', ...counted };
  if (conflict) return { kind: 'conflict', ...counted };
  if (ambiguous) return { kind: 'ambiguous', ...counted };
  if (database?.kind !== 'database') {
    const missingIds = new Set(absentSourceIds.values());
    const missingSourceId =
      absentSourceIds.size === rows.length && missingIds.size === 1
        ? [...missingIds][0]
        : undefined;
    return { kind: 'untraced', ...counted, missingSourceId };
  }
  if (
    (!declared && confirmedRows.size !== rows.length) ||
    (confirmedRows.size > 0 &&
      traced > resolved &&
      confirmedRows.size !== rows.length)
  )
    return { kind: 'conflict', ...counted };
  // A column the database has no place for is named in the report. Showing
  // the view as a view matters more than keeping the exported copy, and a
  // copy nobody can tell from a database is the worse outcome.
  const held = new Set((database.columns ?? []).map(normalized));
  const extraColumns = (table.rows[0]?.values ?? []).some(
    (name) => !held.has(normalized(name))
  );
  // Row identity is only offered when every row of the table reached a page
  // of this database. One row short and the set would be a quieter kind of
  // wrong than the database whole: the table would look complete and hide
  // the row nobody could place.
  const candidates =
    resolvedBodies.size === rows.length
      ? rows.map((row) => resolvedBodies.get(row)!)
      : undefined;
  const recordPaths =
    candidates && new Set(candidates).size === rows.length
      ? candidates
      : undefined;
  return {
    kind: 'database',
    database,
    databasePath: database.path,
    match,
    ...(extraColumns && { extraColumns: true }),
    ...(recordPaths && { recordPaths }),
    ...counted,
  };
}

export function readCollections(
  fragment: DocumentFragment,
  source: string
): Collection[] {
  const tables = Array.from(
    fragment.querySelectorAll('table.collection-content')
  );
  if (tables.length === 0) return [];
  const remainder = fragment.cloneNode(true) as DocumentFragment;
  remainder
    .querySelectorAll('table.collection-content')
    .forEach((table) => table.remove());
  const standalone =
    tables.length === 1 &&
    !remainder.textContent?.trim() &&
    !remainder.querySelector('img,video,audio,object,embed');

  return tables.flatMap((table, index) => {
    const rows = Array.from(table.querySelectorAll('tr')).filter(
      (row) => row.closest('table') === table
    );
    if (rows.length === 0) return [];
    const header = Array.from(rows[0]!.cells);
    const spans = (cell: HTMLTableCellElement) =>
      cell.rowSpan !== 1 || cell.colSpan !== 1;
    const simpleHeader = !header.some(spans);
    let rowGroup: HTMLElement | null = null;
    let spanEnd = 0;
    return [
      {
        index,
        standalone,
        name: table.querySelector('caption')?.textContent?.trim() || '',
        ownerId: notionId(table.closest('[id]')?.id ?? ''),
        widths: header.map((cell) => {
          const value =
            cell
              .getAttribute('style')
              ?.match(/(?:^|;)\s*width\s*:\s*(\d+)px\s*(?:;|$)/i)?.[1] ??
            cell.getAttribute('width')?.match(/^(\d+)(?:px)?$/i)?.[1];
          const width = Number(value);
          return width >= 60 && width <= 1600 ? width : undefined;
        }),
        rows: rows.map((row, position) => {
          if (row.parentElement !== rowGroup) {
            rowGroup = row.parentElement;
            spanEnd = 0;
          }
          const cells = Array.from(row.cells);
          const aligned =
            simpleHeader &&
            position >= spanEnd &&
            cells.length === header.length &&
            !cells.some(spans);
          for (const cell of cells) {
            if (cell.rowSpan !== 1)
              spanEnd = Math.max(
                spanEnd,
                cell.rowSpan === 0 ? Infinity : position + cell.rowSpan
              );
          }
          return {
            values: cells.map((cell) => cell.textContent?.trim() ?? ''),
            ...(aligned && {
              evidence: cells.map((cell) => cellEvidence(cell, source)),
            }),
            notionId: notionId(row.id),
          };
        }),
      },
    ];
  });
}

export function linkedNotionId(href: string) {
  try {
    const url = new URL(href);
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      (url.hostname !== 'app.notion.com' &&
        !/^(?:.+\.)?notion\.(?:so|site)$/i.test(url.hostname))
    )
      return;
    return notionId(decodeURIComponent(url.pathname).replace(/\/$/, ''));
  } catch {
    return undefined;
  }
}

/**
 * The ID of the page or database that a link of the archive names. The file
 * can be missing or be the second CSV of a database, and the name can have no
 * extension. A file of any other kind names no page, whatever it is called.
 */
export function archiveLinkId(base: string, href: string) {
  const path = localPath(base, href) ?? localPath('', href.replace(/^\/+/, ''));
  const name = path?.split('/').at(-1);
  if (!name) return;
  const document = /(?:\.html?|\.md|(?:_all)?\.csv)$/i;
  return notionId(name.replace(document, ''));
}
