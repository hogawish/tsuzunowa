import {
  cleanName,
  dir,
  notionId,
  stem,
} from '../../packages/ui/src/lib/notion-import-html';

export type CollectionRow = {
  values: string[];
  titleHref?: string;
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
  collections?: Collection[];
};

export type CsvTable<T extends Item> = {
  path: string;
  database: T;
  rows: CollectionRow[];
};

export type RowBodyDifference = {
  code: 'row-body-owner-unconfirmed' | 'row-body-csv-row-unconfirmed';
  path: string;
  databasePath?: string;
};

type Claim<T extends Item> = {
  table: CsvTable<T>;
  row: CollectionRow;
};

type Sighting<T extends Item> = {
  source: T;
  table: Collection;
  row: CollectionRow;
  csv?: CsvTable<T>;
  hasIdentity: boolean;
};

const normalized = (value?: string) => (value ?? '').trim().normalize('NFC');
const signature = (values: string[]) => JSON.stringify(values.map(normalized));

function group<K, V>(index: Map<K, V[]>, key: K, value: V) {
  const existing = index.get(key);
  if (existing) existing.push(value);
  else index.set(key, [value]);
}

// Compare through column names because an exported view can reorder columns.
// The entire visible identity tuple must match, with evidence beyond the title.
function indexCsvRows(rows: CollectionRow[]) {
  const columns = (rows[0]?.values ?? []).map(normalized);
  const positions = columns
    .map((_, index) => index)
    .filter((index) => columns[index] !== 'Body page');
  const comparable = positions.map((index) => columns[index]!);
  const indexed = new Map<string, CollectionRow | null>();
  if (
    comparable.length < 2 ||
    comparable.some((column) => !column) ||
    new Set(comparable).size !== comparable.length
  )
    return () => undefined;

  for (const row of rows.slice(1)) {
    const values = positions.map((index) => normalized(row.values[index]));
    if (!values[0] || !values.slice(1).some(Boolean)) continue;
    const key = signature(values);
    indexed.set(key, indexed.has(key) ? null : row);
  }
  return (table: Collection, row: CollectionRow) => {
    const visible = (table.rows[0]?.values ?? []).map(normalized);
    if (new Set(visible).size !== visible.length) return;
    const offsets = comparable.map((column) => visible.indexOf(column));
    if (offsets.some((index) => index < 0)) return;
    return (
      indexed.get(
        signature(offsets.map((index) => normalized(row.values[index])))
      ) ?? undefined
    );
  };
}

export function selectRowBodies<T extends Item>(
  items: ReadonlyMap<string, T>,
  csvTables: CsvTable<T>[],
  childPaths: ReadonlyMap<string, readonly string[]>,
  resolve: (source: string, reference: string) => T | null | undefined
) {
  const folderBodies = new Map<string, T[]>();
  const folderOwners = new Map<string, T | null>();
  const csvById = new Map<string, CsvTable<T> | null>();
  const childrenOf = new Map<string, string[]>();
  for (const item of items.values()) {
    const base = stem(item.path);
    folderOwners.set(base, folderOwners.has(base) ? null : item);
    if (item.kind === 'page')
      group(folderBodies, dir(item.path) + '\0' + cleanName(item.path), item);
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
    row: CollectionRow
  ) => {
    const explicit = table.rows[0]?.values.indexOf('Body page') ?? -1;
    const options = [
      ...new Set(
        [
          pageFor(source, row.titleHref),
          pageFor(source, row.values[explicit]),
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

  for (const table of csvTables) {
    const { path, database, rows } = table;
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
    for (const row of rows.slice(1)) {
      const name = normalized(row.values[0]);
      names.set(name, (names.get(name) ?? 0) + 1);
    }
    for (const row of rows.slice(1)) {
      const name = normalized(row.values[0]);
      const inFolder = folderBodies.get(stem(path) + '/\0' + name);
      const folderBody = inFolder?.length === 1 ? inFolder[0] : undefined;
      const namedRows = named.get(name);
      const companionRow =
        companion && name && names.get(name) === 1 && namedRows?.length === 1
          ? namedRows[0]
          : undefined;
      const explicit = row.values[bodyColumn];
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
      if (!explicit && reference && companion && companionRow) {
        const visible = (companion.rows[0]?.values ?? []).map(normalized);
        const disagrees = columns.some((column, index) => {
          const name = normalized(column);
          const position = visible.indexOf(name);
          return (
            name !== 'Body page' &&
            position >= 0 &&
            position === visible.lastIndexOf(name) &&
            normalized(row.values[index]) !==
              normalized(companionRow.values[position])
          );
        });
        if (disagrees) {
          group(mismatched, reference, table);
          continue;
        }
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
        const body = htmlTarget(source.path, table, row);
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
  const defer = (body: T, csv?: CsvTable<T>) => {
    held.set(body.path, {
      code: csv ? 'row-body-csv-row-unconfirmed' : 'row-body-owner-unconfirmed',
      path: body.path,
      ...(csv && { databasePath: csv.database.path }),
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
    if (owners.size === 1) {
      const owner = [...owners][0]!;
      if (
        contested.has(body) ||
        !structuralAgrees(body, owner.database.path) ||
        observed.some((view) => !view.hasIdentity)
      ) {
        defer(body);
        continue;
      }
      const ownedViews = observed.filter(
        (view) => view.csv === owner && view.hasIdentity
      );
      if (
        !csvClaims.length &&
        new Set(ownedViews.map(({ table }) => table)).size > 1
      ) {
        defer(body);
        continue;
      }
      if (mismatched.has(body)) {
        defer(body, owner);
        continue;
      }
      let lookup = csvIndexes.get(owner);
      if (!lookup) {
        lookup = indexCsvRows(owner.rows);
        csvIndexes.set(owner, lookup);
      }
      const matched = new Set(csvClaims.map(({ row }) => row));
      for (const view of ownedViews) {
        const row = lookup(view.table, view.row);
        if (row) matched.add(row);
      }
      if (matched.size !== 1) {
        defer(body, owner);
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
      (observed[0]!.hasIdentity || observed[0]!.table.standalone) &&
      structuralAgrees(body, observed[0]!.source.path)
    ) {
      const { row, source } = observed[0]!;
      assignments.set(body, { row, parent: source.path });
    } else {
      defer(body);
    }
  }

  const assignedByRow = new Map<CollectionRow, T[]>();
  for (const [body, { row }] of assignments) group(assignedByRow, row, body);
  for (const assigned of assignedByRow.values()) {
    if (assigned.length < 2) continue;
    for (const body of assigned) {
      defer(body, assignments.get(body)?.csv);
      assignments.delete(body);
    }
  }

  function parentOf(path: string) {
    const item = items.get(path);
    const attached = item && assignments.get(item);
    if (attached) return attached.parent;
    const structural = childrenOf.get(path);
    if (structural?.length === 1) return structural[0];
    for (let prefix = dir(path); prefix; prefix = dir(prefix.slice(0, -1))) {
      const owner = folderOwners.get(prefix.slice(0, -1));
      if (owner && owner.path !== path && owner.kind !== 'database')
        return owner.path;
    }
  }
  const checked = new Set<string>();
  const cyclic = new Set<string>();
  for (const body of assignments.keys()) {
    const chain = new Map<string, number>();
    let path: string | undefined = body.path;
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
  const bodies = new Map<CollectionRow, T>();
  const references = new Map<CollectionRow, string>();
  for (const [body, assignment] of assignments) {
    if (cyclic.has(body.path)) {
      defer(body);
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
    differences: [...held.values()].sort((a, b) =>
      a.path.localeCompare(b.path)
    ),
  };
}
