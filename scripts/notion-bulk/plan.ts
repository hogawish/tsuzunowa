import type { DatabaseSync } from 'node:sqlite';

import {
  generateFractionalIndex,
  generateId,
  IdType,
  type NodeAttributes,
  type DatabaseViewAttributes,
  FileStatus,
} from '@colanode/core';
import { JSDOM } from 'jsdom';

import { mapContentsToBlocks } from '../../packages/client/src/lib/editor';
import {
  buildNotionRecordFields,
  planNotionFields,
  type NotionImportRow,
} from '../../packages/ui/src/lib/notion-import-fields';
import {
  cleanName,
  dir,
  localPath,
  notionId,
  parseNotionCsv,
  parseNotionDocument,
  readNotionBlocks,
  readNotionChildPaths,
  restoreNotionChildParents,
  scanNotionAttachments,
  stem,
  unresolvedNotionParentPage,
  unresolvedNotionParents,
} from '../../packages/ui/src/lib/notion-import-html';
import { documentText, type ArchiveFile } from './archive';
import {
  archiveDatabaseId,
  bindRows,
  type NotionDatabase,
  type RowsFile,
} from './notion-rows';
import { putMeta } from './checkpoint';
import { MUTATION_LIMIT, planDocument } from './document-updates';
import {
  cellEvidence,
  cyclicPaths,
  exactFolderParent,
  folderIndex,
  selectRowBodies,
  type Collection,
  type CollectionRow,
  type CsvTable,
  type RowBodyDifference,
} from './row-bodies';

export type NotionParent = {
  parent: string | null;
  kind: 'page' | 'database';
};

type Item = NotionImportRow & {
  id: string;
  path: string;
  name: string;
  kind: 'page' | 'database' | 'record';
  parent?: string;
  html?: string;
  collections?: Collection[];
  inline?: Map<number, string>;
  inlineViews?: Set<number>;
  /** The ID the archive marks this database with, for paths that carry none. */
  sourceId?: string;
  columns?: string[];
  widths?: (number | undefined)[];
  records?: string[];
  linkedBody?: string;
  /** The archive marks this page as a row of some database. */
  row?: boolean;
  ambiguousPropertyTypes?: Map<string, Set<string>>;
};

export type DatabaseColumnTypes = {
  source: { path: string };
  destination: { id: string };
  notionApi?: { databaseId: string; fetchedAt: string };
  columns: {
    name: string;
    sourceIndex?: number;
    ambiguousHeading?: boolean;
    sourceTypes: { type: string; rows: number }[];
    apiTypes?: { name: string; type: string; options?: string[] }[];
    ambiguousRows: number;
    destination?: { id: string; type: string };
  }[];
};

function describeColumns(
  database: Item,
  rows: Item[],
  planned: ReturnType<typeof planNotionFields>,
  api?: {
    databaseId: string;
    fetchedAt: string;
    fields: NotionDatabase['fields'];
  }
): DatabaseColumnTypes {
  const evidence = new Map<
    string,
    { types: Map<string, number>; ambiguousRows: number }
  >();
  for (const row of rows) {
    for (const [name, property] of row.properties ?? []) {
      const observed = evidence.get(name) ?? {
        types: new Map<string, number>(),
        ambiguousRows: 0,
      };
      const types = property
        ? [property.type]
        : (row.ambiguousPropertyTypes?.get(name) ?? []);
      if (!property) observed.ambiguousRows++;
      for (const type of types)
        observed.types.set(type, (observed.types.get(type) ?? 0) + 1);
      evidence.set(name, observed);
    }
  }
  const headings = database.columns ?? [];
  const occurrence = new Map<string, number>();
  const key = (value: string) => value.trim().normalize('NFC');
  const apiTypes = new Map<
    string,
    { name: string; type: string; options?: string[] }[]
  >();
  for (const [name, field] of Object.entries(api?.fields ?? {})) {
    const canonical = key(name);
    const sameName = apiTypes.get(canonical) ?? [];
    sameName.push({ name, ...field });
    apiTypes.set(canonical, sameName);
  }
  for (const heading of headings) {
    const name = key(heading);
    occurrence.set(name, (occurrence.get(name) ?? 0) + 1);
  }
  const describe = (name: string) => {
    const observed = evidence.get(key(name));
    const fromApi = apiTypes.get(key(name));
    return {
      sourceTypes: [...(observed?.types ?? [])]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([type, rows]) => ({ type, rows })),
      ambiguousRows: observed?.ambiguousRows ?? 0,
      ...(fromApi && { apiTypes: fromApi }),
    };
  };
  const columns: DatabaseColumnTypes['columns'] = headings.map(
    (name, sourceIndex) => {
      const field =
        sourceIndex === 0
          ? { id: 'name', type: 'name' }
          : planned[sourceIndex - 1]!.field;
      return {
        name,
        sourceIndex,
        ...((occurrence.get(key(name)) ?? 0) > 1 && { ambiguousHeading: true }),
        ...describe(name),
        destination: { id: field.id, type: field.type },
      };
    }
  );
  for (const name of new Set([...evidence.keys(), ...apiTypes.keys()])) {
    if (!occurrence.has(name)) columns.push({ name, ...describe(name) });
  }
  return {
    source: { path: database.path },
    destination: { id: database.id },
    ...(api && {
      notionApi: { databaseId: api.databaseId, fetchedAt: api.fetchedAt },
    }),
    columns,
  };
}

export type PlanSummary = {
  rootId: string;
  archiveEntries: number;
  pages: number;
  databases: number;
  records: number;
  tableViews: number;
  /** Embedded tables restored as a view of the database they show. */
  linkedDatabaseViews: number;
  attachments: number;
  attachmentBytes: number;
  rewrittenLinks: number;
  largeDocuments: {
    path: string;
    kind: 'page' | 'record';
    singleRequestBytes: number;
    updates: number;
    status: 'split' | 'blocked';
  }[];
  oversizedFiles: {
    path: string;
    name: string;
    size: number;
  }[];
  blockedDocuments: number;
  warnings: string[];
  fieldFallbacks: { path: string; name: string }[];
  rowBodyDifferences: RowBodyDifference[];
  ambiguousFolderParents: string[];
  unresolvedParents: string[];
  /** Parents taken from the Notion API instead of the archive layout. */
  notionApiParents: number;
  /** Items the API placed under a database; the archive decides those. */
  notionApiDatabaseParents: number;
  /** Pages the archive marks as rows that no database claimed. */
  unclaimedRowPages: number;
  /** Row bodies paired to a row by title alone, when that was allowed. */
  titlePairedRows: number;
  /** Row bodies bound to their row by the ID Notion holds for it. */
  notionBoundRows: number;
};

function readCollections(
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

function linkedNotionId(href: string) {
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

function viewFor(database: Item, fields: string[]): DatabaseViewAttributes {
  let index: string | null = null;
  const entries = fields.map((id, column) => {
    index = generateFractionalIndex(index, null);
    return [
      id,
      {
        id,
        index,
        display: true,
        ...(database.widths?.[column] && column > 0
          ? { width: database.widths[column] }
          : {}),
      },
    ] as const;
  });
  return {
    type: 'database_view',
    parentId: database.id,
    layout: 'table',
    name: 'Imported table',
    index: 'a0',
    fields: Object.fromEntries(entries),
    manualSort: true,
    manualRowOrder: database.records ?? [],
    ...(database.widths?.[0] ? { nameWidth: database.widths[0] } : {}),
  };
}

export async function buildPlan(
  db: DatabaseSync,
  archive: ReadonlyMap<string, ArchiveFile>,
  workspaceId: string,
  parentId: string,
  rootName: string,
  maxFileBytes?: number,
  notionParents?: ReadonlyMap<string, NotionParent>,
  pairRowsByTitle = false,
  notionRows?: RowsFile
): Promise<PlanSummary> {
  const dom = new JSDOM('');
  try {
    return await planWithDocument(
      db,
      dom.window.document,
      archive,
      workspaceId,
      parentId,
      rootName,
      maxFileBytes,
      notionParents,
      pairRowsByTitle,
      notionRows
    );
  } finally {
    dom.window.close();
  }
}

async function planWithDocument(
  db: DatabaseSync,
  document: Document,
  archive: ReadonlyMap<string, ArchiveFile>,
  workspaceId: string,
  parentId: string,
  rootName: string,
  maxFileBytes?: number,
  notionParents?: ReadonlyMap<string, NotionParent>,
  pairRowsByTitle = false,
  notionRows?: RowsFile
): Promise<PlanSummary> {
  const rootId = generateId(IdType.Page);
  const warnings = new Set([
    'Typed fields use evidence from confirmed HTML rows. Other fields retain text. The imported table keeps the exported column and row order.',
  ]);
  const totals: PlanSummary = {
    rootId,
    archiveEntries: archive.size,
    pages: 0,
    databases: 0,
    records: 0,
    tableViews: 0,
    linkedDatabaseViews: 0,
    attachments: 0,
    attachmentBytes: 0,
    rewrittenLinks: 0,
    largeDocuments: [],
    oversizedFiles: [],
    blockedDocuments: 0,
    warnings: [],
    fieldFallbacks: [],
    rowBodyDifferences: [],
    ambiguousFolderParents: [],
    unresolvedParents: [],
    notionApiParents: 0,
    notionApiDatabaseParents: 0,
    unclaimedRowPages: 0,
    titlePairedRows: 0,
    notionBoundRows: 0,
  };
  const items = new Map<string, Item>();
  const childPaths = new Map<string, string[]>();
  const explicitAttachments = new Set<string>();
  const oversizedPaths = new Set<string>();

  for (const [path, entry] of archive) {
    if (!/\.(?:html?|md)$/i.test(path)) continue;
    const text = await documentText(entry);
    for (const target of scanNotionAttachments(document, path, text))
      explicitAttachments.add(target);
    const { title, fragment, row, properties, ambiguousPropertyTypes } =
      parseNotionDocument(document, path, text);
    const children = readNotionChildPaths(fragment, path);
    if (children.length) childPaths.set(path, children);
    items.set(path, {
      id: '',
      path,
      name: title,
      kind: 'page',
      html: path,
      row,
      ...(properties.size && { properties }),
      ...(ambiguousPropertyTypes.size && { ambiguousPropertyTypes }),
      collections: readCollections(fragment, path),
    });
  }
  for (const path of explicitAttachments) items.delete(path);

  const byStem = new Map<string, Item | null>();
  const bodiesByNotionId = new Map<string, Item | null>();
  for (const item of items.values()) {
    const itemStem = stem(item.path);
    byStem.set(itemStem, byStem.has(itemStem) ? null : item);
    const id = notionId(itemStem);
    if (id) bodiesByNotionId.set(id, bodiesByNotionId.has(id) ? null : item);
  }

  const aliases = new Map<string, Item>();
  const csvTables: CsvTable<Item>[] = [];
  for (const [path, entry] of archive) {
    if (!/\.csv$/i.test(path) || explicitAttachments.has(path)) continue;
    const main = path.replace(/_all\.csv$/i, '.csv');
    if (main !== path && archive.has(main) && !explicitAttachments.has(main))
      continue;
    const database: Item = byStem.get(stem(path)) ?? {
      id: '',
      path,
      name: cleanName(path),
      kind: 'database',
    };
    database.kind = 'database';
    items.set(database.path, database);
    aliases.set(path, database);
    const rows = parseNotionCsv(await documentText(entry)).map((values) => ({
      values,
    }));
    csvTables.push({ path, database, rows });
  }

  function resolveBodyReference(source: string, href: string) {
    const path = localPath(source, href);
    const local = path ? items.get(path) : undefined;
    if (local) return local;
    const id =
      /^(?:[a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i.test(href)
        ? notionId(href)
        : linkedNotionId(href);
    return id ? bodiesByNotionId.get(id) : undefined;
  }

  const csvById = new Map<string, CsvTable<Item> | null>();
  const idsByPath = new Map<string, string>();
  for (const table of csvTables) {
    const id =
      archiveDatabaseId(table.path) ?? archiveDatabaseId(table.database.path);
    if (!id) continue;
    csvById.set(id, csvById.has(id) ? null : table);
    idsByPath.set(table.database.path, id);
  }
  const boundByDb = new Map<string, Map<string, CollectionRow>>();
  function resolveApiRow(body: Item, difference: RowBodyDifference) {
    const id = notionId(stem(body.path));
    if (!id || bodiesByNotionId.get(id) !== body) return;
    const parent = notionParents?.get(id);
    const archiveOwner = difference.databasePath
      ? idsByPath.get(difference.databasePath)
      : undefined;
    if (
      parent &&
      (parent.kind !== 'database' ||
        (archiveOwner && archiveOwner !== parent.parent))
    )
      return null;
    const owner = archiveOwner ?? parent?.parent;
    if (!owner) return;
    const source = notionRows?.databases[owner];
    const table = csvById.get(owner);
    if (!source) return;
    if (
      !table ||
      (difference.databasePath &&
        difference.databasePath !== table.database.path)
    )
      return null;
    let bound = boundByDb.get(owner);
    if (!bound) {
      bound = bindRows(
        source.rows,
        table.rows.slice(1),
        table.rows[0]?.values ?? []
      );
      boundByDb.set(owner, bound);
    }
    const row = bound.get(id);
    return row ? { row, table } : null;
  }
  // Gather and resolve every body claim before changing any item to a record.
  const folders = folderIndex(items);
  const { bodies, references, differences, titled, notionBound } =
    selectRowBodies(
      items,
      csvTables,
      childPaths,
      resolveBodyReference,
      folders,
      pairRowsByTitle,
      notionRows && resolveApiRow
    );
  totals.rowBodyDifferences = differences;
  totals.notionBoundRows = notionBound;
  totals.titlePairedRows = titled;
  if (titled)
    warnings.add(
      `Paired ${titled} row bodies to a row by title alone, as the run allows.`
    );
  const heldBodies = new Set(differences.map(({ path }) => path));
  const unconfirmedOwners = differences.filter(
    ({ code }) => code === 'row-body-owner-unconfirmed'
  ).length;
  const unconfirmedRows = differences.length - unconfirmedOwners;
  if (unconfirmedOwners)
    warnings.add(
      `Retained ${unconfirmedOwners} separate row bodies whose owning database was unclear.`
    );
  if (unconfirmedRows)
    warnings.add(
      `Retained ${unconfirmedRows} separate row bodies whose exact CSV row was unclear.`
    );

  let unpairedCsvRows = 0;
  function attachRows(
    database: Item,
    rows: Collection['rows'],
    csvPath?: string
  ) {
    database.columns = rows[0]?.values ?? [];
    database.kind = 'database';
    database.records = [];
    for (const [index, row] of rows.slice(1).entries()) {
      const matched = bodies.get(row);
      const item: Item = matched ?? {
        id: '',
        path: database.path + '#row-' + index,
        kind: 'record',
        name:
          row.values[0] ||
          items.get(references.get(row) ?? '')?.name ||
          'Untitled',
        linkedBody: references.get(row),
      };
      if (csvPath && !matched) unpairedCsvRows++;
      item.kind = 'record';
      item.name = row.values[0] || item.name;
      item.parent = database.path;
      item.values = row.values;
      items.set(item.path, item);
      database.records.push(item.path);
    }
  }

  for (const { path, database, rows } of csvTables)
    attachRows(database, rows, path);
  if (unpairedCsvRows)
    warnings.add(
      `Kept ${unpairedCsvRows} CSV ${unpairedCsvRows === 1 ? 'row' : 'rows'} without paired body pages. These rows lacked a matching body or unambiguous ownership evidence.`
    );

  // Notion exports a linked view of a database as another table of its own
  // rows. Every row of such a table is a page that already belongs to that
  // database, so the archive itself says which database the table shows.
  // Restoring the view keeps one copy of each row instead of a second, empty
  // row that only links back to the first.
  let partialViews = 0;
  let mixedViews = 0;
  let differentColumnViews = 0;
  function viewedDatabase(table: Collection): Item | undefined {
    const rows = table.rows.slice(1);
    if (!rows.length) return undefined;
    const owners = new Set<string>();
    const viewedRows = new Set<string>();
    let referenced = 0;
    for (const row of rows) {
      const body = references.get(row);
      const parent = body ? items.get(body)?.parent : undefined;
      if (!body || !parent) continue;
      referenced++;
      owners.add(parent);
      viewedRows.add(body);
    }
    if (!referenced) return undefined;
    if (referenced !== rows.length || owners.size !== 1) {
      mixedViews++;
      return undefined;
    }
    const source = items.get([...owners][0]!);
    if (source?.kind !== 'database' || !source.records) return undefined;
    // A table that shows only some of the rows carries a filter the archive
    // does not describe. A view of the whole database would put rows on the
    // page that Notion kept off it, so the table is copied as it is today.
    if (
      source.records.length !== rows.length ||
      viewedRows.size !== rows.length ||
      source.records.some((path) => !viewedRows.has(path))
    ) {
      partialViews++;
      return undefined;
    }
    // A linked block uses the source columns. Keep the exported table when
    // those columns would differ from the ones shown here.
    const columns = table.rows[0]?.values ?? [];
    if (
      source.columns?.length !== columns.length ||
      source.columns.some((name, index) => name !== columns[index])
    ) {
      differentColumnViews++;
      return undefined;
    }
    return source;
  }

  for (const item of [...items.values()]) {
    if (item.kind === 'database') continue;
    for (const table of item.collections ?? []) {
      // A page that is nothing but one table is the database's own page, so
      // it becomes that database rather than a view of another one.
      const standalone =
        table.standalone && item.kind === 'page' && !heldBodies.has(item.path);
      const viewed = standalone ? undefined : viewedDatabase(table);
      if (viewed) {
        item.inline ??= new Map();
        item.inlineViews ??= new Set();
        item.inline.set(table.index, viewed.path);
        item.inlineViews.add(table.index);
        totals.linkedDatabaseViews++;
        continue;
      }
      const database: Item = standalone
        ? item
        : {
            id: '',
            path: item.path + '#inline-db-' + table.index,
            name: table.name || item.name + ' database ' + (table.index + 1),
            kind: 'database',
            parent: item.path,
            html: item.html,
          };
      attachRows(database, table.rows);
      database.widths = table.widths;
      if (table.ownerId) database.sourceId = table.ownerId;
      if (database !== item) {
        items.set(database.path, database);
        item.inline ??= new Map();
        item.inline.set(table.index, database.path);
      }
    }
  }
  if (partialViews)
    warnings.add(
      `Copied ${partialViews} embedded ${partialViews === 1 ? 'table' : 'tables'} that did not match the full row set of another database. The exported rows were kept as they are.`
    );
  if (mixedViews)
    warnings.add(
      `Copied ${mixedViews} embedded ${mixedViews === 1 ? 'table' : 'tables'} whose rows did not all belong to one other database.`
    );
  if (differentColumnViews)
    warnings.add(
      `Copied ${differentColumnViews} embedded ${differentColumnViews === 1 ? 'table' : 'tables'} that showed different columns from the source database.`
    );

  if (!items.size) throw new Error('No documents found in the archive.');
  const notionPages = new Map<string, Item>();
  const ambiguousFolders = new Set<string>();
  for (const item of items.values()) {
    item.id = generateId(
      item.kind === 'page'
        ? IdType.Page
        : item.kind === 'database'
          ? IdType.Database
          : IdType.Record
    );
    const linkId =
      item.html === item.path ? notionId(stem(item.path)) : undefined;
    if (linkId) {
      if (notionPages.has(linkId))
        throw new Error('Duplicate Notion page ID: ' + linkId);
      notionPages.set(linkId, item);
    }
    if (!item.parent) {
      const candidate = exactFolderParent(item.path, folders);
      if (candidate === null) ambiguousFolders.add(item.path);
      else if (candidate?.kind === 'database')
        warnings.add(
          'An unmatched DB row body was retained as a separate page.'
        );
      else if (candidate) item.parent = candidate.path;
    }
  }
  for (const item of items.values()) {
    if (item.kind === 'database')
      item.records = item.records?.map((path) => items.get(path)!.id);
  }

  const byPath = new Map([...items, ...aliases]);
  const uncertain = restoreNotionChildParents(childPaths, byPath, warnings);
  const harvestedParents = new Map<string, string>();
  // For items the archive could not place, follow harvested Notion parents.
  // Joining a database also decides a row's fields, which the archive owns.
  for (const [notionId, item] of notionParents?.size ? notionPages : []) {
    if (item.parent) continue;
    // Walk up until the chain reaches something the archive also holds:
    // a container may sit between the two without being exported.
    const seen = new Set([notionId]);
    let placed = notionParents!.get(notionId);
    while (
      placed?.parent &&
      !seen.has(placed.parent) &&
      !notionPages.has(placed.parent)
    ) {
      seen.add(placed.parent);
      placed = notionParents!.get(placed.parent);
    }
    const owner = placed?.parent ? notionPages.get(placed.parent) : undefined;
    if (!owner || owner.path === item.path) continue;
    if (placed!.kind === 'database' || owner.kind !== 'page') {
      // The row keeps its values in the archive, so the CSV pairing owns it.
      totals.notionApiDatabaseParents++;
      continue;
    }
    harvestedParents.set(item.path, owner.path);
  }
  const harvestedCycles = cyclicPaths(
    harvestedParents.keys(),
    (path) => items.get(path)?.parent ?? harvestedParents.get(path)
  );
  for (const [child, parent] of harvestedParents) {
    if (harvestedCycles.has(child)) {
      uncertain.add(child);
      warnings.add('Circular Notion API parent relationships were ignored.');
    } else {
      items.get(child)!.parent = parent;
      totals.notionApiParents++;
    }
  }
  const linked = new Map<string, Set<string>>();
  for (const [source, targets] of childPaths) {
    if (!items.has(source)) continue;
    for (const path of targets) {
      const target = byPath.get(path)?.path ?? path;
      const parents = linked.get(target) ?? new Set<string>();
      parents.add(source);
      linked.set(target, parents);
    }
  }
  const proposed = new Map<string, string>();
  // Only use the immediate folder as a fallback. Never bypass an
  // unmatched database or override a rejected child link.
  for (const item of items.values()) {
    if (item.parent || heldBodies.has(item.path)) continue;
    const folder = dir(item.path).slice(0, -1);
    if (!folder || folders.exact.has(folder)) continue;
    const owner = folders.shortened.get(folder);
    if (!owner || owner.kind === 'database') continue;
    // A record may also contain a link-to-page block. Require agreement.
    const sources = linked.get(item.path);
    if (sources && (sources.size !== 1 || !sources.has(owner.path))) continue;
    proposed.set(item.path, owner.path);
  }
  const cycles = cyclicPaths(
    proposed.keys(),
    (path) => items.get(path)?.parent ?? proposed.get(path)
  );
  for (const [child, parent] of proposed) {
    if (cycles.has(child)) {
      uncertain.add(child);
      warnings.add('Skipped a cyclic Notion folder relationship.');
    } else items.get(child)!.parent = parent;
  }
  for (const item of items.values())
    if (item.row && item.kind === 'page' && !item.parent)
      totals.unclaimedRowPages++;
  totals.ambiguousFolderParents = [...ambiguousFolders]
    .filter((path) => !items.get(path)?.parent)
    .sort();
  for (const path of ambiguousFolders) uncertain.add(path);
  for (const path of heldBodies) uncertain.add(path);
  const confirmedRoots = new Set<string>();
  for (const item of items.values()) {
    const id = idsByPath.get(item.path) ?? notionId(stem(item.path));
    const parent = id ? notionParents?.get(id) : undefined;
    if (parent?.parent === null) confirmedRoots.add(item.path);
    else if (item.row || parent?.parent) uncertain.add(item.path);
  }
  totals.unresolvedParents = unresolvedNotionParents(
    items.values(),
    uncertain,
    confirmedRoots
  );
  const unresolved = new Set(totals.unresolvedParents);
  const unresolvedId = unresolved.size ? generateId(IdType.Page) : rootId;
  if (unresolved.size)
    warnings.add(
      `Items with unresolved parents go under "${unresolvedNotionParentPage.name}" (${unresolved.size} total).`
    );
  const recordsById = new Map(
    [...items.values()]
      .filter(({ kind }) => kind === 'record')
      .map((item) => [item.id, item])
  );
  const databaseFields = new Map<string, ReturnType<typeof planNotionFields>>();
  const columnTypes: DatabaseColumnTypes[] = [];
  for (const item of items.values()) {
    if (item.kind !== 'database') continue;
    const rows = (item.records ?? []).map((id) => recordsById.get(id)!);
    const columns = planNotionFields(
      item.columns ?? [],
      rows,
      warnings,
      item.name,
      (name) => totals.fieldFallbacks.push({ path: item.path, name })
    );
    databaseFields.set(item.path, columns);
    const apiId = idsByPath.get(item.path) ?? archiveDatabaseId(item.path);
    const apiSource =
      apiId && csvById.get(apiId) !== null
        ? notionRows?.databases[apiId]
        : undefined;
    columnTypes.push(
      describeColumns(
        item,
        rows,
        columns,
        apiId && apiSource && notionRows
          ? {
              databaseId: apiId,
              fetchedAt: notionRows.fetchedAt,
              fields: apiSource.fields,
            }
          : undefined
      )
    );
  }
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const insert = db.prepare(
    'INSERT INTO nodes(id, path, parent_id, attrs, source_id) VALUES (?, ?, ?, ?, ?)'
  );
  const insertFile = db.prepare(
    'INSERT INTO files(id, owner, path, size) VALUES (?, ?, ?, ?)'
  );

  const insertBody = db.prepare(
    'INSERT INTO body_updates(node_id, position, payload) VALUES (?, ?, ?)'
  );
  const add = (
    id: string,
    path: string,
    attrs: NodeAttributes,
    sourceId?: string
  ) => {
    if (!('parentId' in attrs) || !attrs.parentId)
      throw new Error('Invalid planned parent.');
    insert.run(
      id,
      path,
      attrs.parentId,
      JSON.stringify(attrs),
      sourceId ?? null
    );
  };

  async function visit(item: Item) {
    if (visited.has(item.path)) return;
    if (visiting.has(item.path))
      throw new Error('Cycle in the Notion page hierarchy.');
    visiting.add(item.path);
    const parent = item.parent ? items.get(item.parent) : undefined;
    if (parent) await visit(parent);
    const parentId =
      parent?.id ?? (unresolved.has(item.path) ? unresolvedId : rootId);

    if (item.kind === 'database') {
      const columns = databaseFields.get(item.path)!;
      const fields = ['name', ...columns.map(({ field }) => field.id)];
      add(
        item.id,
        item.path,
        {
          type: 'database',
          parentId,
          name: item.name,
          nameField: { name: item.columns?.[0] || 'Name' },
          fields: Object.fromEntries(
            columns.map(({ field }) => [field.id, field])
          ),
        },
        item.sourceId
      );
      const view = viewFor(item, fields);
      add(generateId(IdType.DatabaseView), item.path + '#table-view', view);
      totals.databases++;
      totals.tableViews++;
    } else {
      const columns = parent ? (databaseFields.get(parent.path) ?? []) : [];
      const attrs: NodeAttributes =
        item.kind === 'record'
          ? {
              type: 'record',
              name: item.name,
              parentId,
              databaseId: parentId,
              fields: buildNotionRecordFields(columns, item),
            }
          : { type: 'page', name: item.name, parentId };
      const resolvePage = (base: string, href: string) =>
        byPath.get(localPath(base, href) ?? '') ??
        notionPages.get(linkedNotionId(href) ?? '');
      const reader = readNotionBlocks({
        document,
        byPath,
        hasFile: (path) => archive.has(path),
        warnings,
        resolvePage,
      });
      let content: ReturnType<typeof reader.blocks> = [];
      if (item.html) {
        const { fragment } = parseNotionDocument(
          document,
          item.html,
          await documentText(archive.get(item.html)!)
        );
        for (const [index, table] of Array.from(
          fragment.querySelectorAll('table.collection-content')
        ).entries()) {
          const path = item.inline?.get(index);
          if (path) {
            table.setAttribute('data-notion-import-database', path);
            if (item.inlineViews?.has(index))
              table.setAttribute('data-notion-import-database-view', '');
          }
        }
        content = reader.blocks(fragment.childNodes, item.html);
      } else if (item.kind === 'record') {
        const column = parent?.columns?.indexOf('Body') ?? -1;
        const value = item.values?.[column];
        if (value)
          content = [
            { type: 'paragraph', content: [{ type: 'text', text: value }] },
          ];
        if (item.linkedBody)
          content.push({
            type: 'paragraph',
            content: [
              {
                type: 'text',
                text: 'Open original record',
                marks: [
                  {
                    type: 'link',
                    attrs: { href: 'import:' + item.linkedBody },
                  },
                ],
              },
            ],
          });
      }
      const plannedFiles: {
        id: string;
        path: string;
        attrs: NodeAttributes;
        size: number;
      }[] = [];
      function resolveBlocks(blocks: typeof content) {
        for (const block of blocks) {
          const attachment = block.attrs?.importAttachmentPath as
            | string
            | undefined;
          const target = block.attrs?.importTarget as string | undefined;
          if (attachment) {
            const file = archive.get(attachment)!;
            const info = reader.attachments.get(attachment)!;
            if (!file.size)
              throw new Error('Empty referenced attachment: ' + attachment);
            if (maxFileBytes && file.size > maxFileBytes) {
              if (!oversizedPaths.has(attachment)) {
                oversizedPaths.add(attachment);
                totals.oversizedFiles.push({
                  path: attachment,
                  name: info.name,
                  size: file.size,
                });
              }
              warnings.add(
                'Some attachments exceed the configured one-file limit. They were kept as text and were not uploaded.'
              );
              block.type = 'paragraph';
              block.content = [{ type: 'text', text: info.name }];
              block.attrs = { id: generateId(IdType.Block) };
              continue;
            }
            const id = generateId(IdType.File);
            const extension =
              info.name.match(/\.[A-Za-z0-9]{1,16}$/)?.[0] ?? '';
            plannedFiles.push({
              id,
              path: attachment,
              size: file.size,
              attrs: {
                type: 'file',
                parentId: item.id,
                subtype: info.subtype,
                name: info.name,
                originalName: info.name,
                mimeType: info.mimeType,
                extension,
                size: file.size,
                version: '1',
                status: FileStatus.Pending,
              },
            });
            block.attrs = { id };
          } else if (target) {
            const id = byPath.get(target)?.id;
            if (!id) throw new Error('Missing target: ' + target);
            block.attrs = block.attrs?.importLinkedView
              ? {
                  // The block is the view, so it carries an ID of its own and
                  // points at the database it shows.
                  id: generateId(IdType.Block),
                  inline: true,
                  sourceDatabaseId: id,
                }
              : { id, inline: block.attrs?.inline };
            totals.rewrittenLinks++;
          } else if (block.type !== 'text' && block.type !== 'hardBreak') {
            block.attrs = { ...block.attrs, id: generateId(IdType.Block) };
          }
          for (const mark of block.marks ?? []) {
            const href = String(mark.attrs?.href ?? '');
            if (mark.type !== 'link' || !href.startsWith('import:')) continue;
            const id = byPath.get(href.slice(7))?.id;
            if (!id) throw new Error('Missing target: ' + href);
            mark.attrs = { href: '/' + workspaceId + '/' + id };
            totals.rewrittenLinks++;
          }
          if (block.content) resolveBlocks(block.content);
        }
      }
      resolveBlocks(content);
      const body = mapContentsToBlocks(item.id, content, new Map());
      const plan = planDocument(item.id, body);
      if (plan.bytes > MUTATION_LIMIT) {
        totals.largeDocuments.push({
          path: item.path,
          kind: item.kind,
          singleRequestBytes: plan.bytes,
          updates: plan.updates.length,
          status: plan.blocked ? 'blocked' : 'split',
        });
        if (plan.blocked) totals.blockedDocuments++;
      }
      add(item.id, item.path, attrs);
      for (const [position, mutation] of plan.updates.entries())
        insertBody.run(item.id, position, JSON.stringify(mutation));
      for (const file of plannedFiles) {
        add(file.id, item.path + '#file-' + file.id, file.attrs);
        insertFile.run(file.id, item.id, file.path, file.size);
        totals.attachments++;
        totals.attachmentBytes += file.size;
      }
      if (item.kind === 'record') totals.records++;
      else totals.pages++;
    }
    visiting.delete(item.path);
    visited.add(item.path);
  }

  db.exec('BEGIN');
  try {
    add(rootId, '#root', { type: 'page', name: rootName, parentId });
    if (unresolved.size)
      add(unresolvedId, unresolvedNotionParentPage.path, {
        type: 'page',
        name: unresolvedNotionParentPage.name,
        parentId: rootId,
      });
    for (const item of items.values()) await visit(item);
    if (totals.blockedDocuments)
      warnings.add(
        'Some document metadata cannot fit in a bounded API update. The plan is complete, and apply is blocked until those documents can be migrated without loss.'
      );
    totals.warnings = [...warnings];
    putMeta(db, 'database-column-types', columnTypes);
    putMeta(db, 'summary', totals);
    db.exec('COMMIT');
    return totals;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
