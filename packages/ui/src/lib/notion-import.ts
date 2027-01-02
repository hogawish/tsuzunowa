import type { JSONContent } from '@tiptap/core';
import { strFromU8, unzipSync } from 'fflate';

import { mapContentsToBlocks } from '@colanode/client/lib';
import {
  BODY_FORM,
  generateFractionalIndex,
  generateId,
  IdType,
  richTextContentSchema,
  type NodeAttributes,
  type FileSubtype,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { readImageLayout } from '@colanode/ui/lib/image-layout';
import { attachmentMime } from '@colanode/ui/lib/notion-attachments';

import {
  databaseEmbedMessages,
  databaseEmbedSelector,
  placeDatabasesAtHome,
  planDatabaseEmbeds,
  readDatabaseEmbeds,
  readDatabasePage,
  resolveDatabaseEmbeds,
  savedSorts,
  type DatabaseEmbed,
  type DatabaseEmbedDifference,
  type EmbedPlacement,
} from './notion-import-embeds';
import {
  buildNotionRecordFields,
  planNotionFields,
  readRelationTargets,
  type WithheldRelation,
  type NotionImportRow,
} from './notion-import-fields';
import {
  archivePath,
  cleanName,
  dir,
  findLinkedBlocks,
  iconMimeType,
  linkedBlockId,
  localPath,
  readBlockLinks,
  stem,
  tableOfContentsWarning,
  parseNotionCsv,
  parseNotionDocument,
  readNotionBlocks,
  readNotionChildPaths,
  restoreNotionChildParents,
  rowValuesTable,
  rowValuesWarning,
  scanNotionAttachments,
  unresolvedNotionParentPage,
  unresolvedNotionParents,
  notionId,
  missingIconsWarning,
  type NotionPageIcon,
  relationDifferences,
  relationsWithheldWarning,
} from './notion-import-html';
import { readRollupNames } from './notion-import-rollups';
import {
  databasePagesById,
  folderIndex,
  linkedDatabaseOwner,
  archiveLinkId,
  linkedNotionId,
  matchLinkedDatabase,
  notionCsvFolderStem,
  readCollections,
  selectRowBodies,
  unnamedRowFolders,
  wholeNotionTable,
  type Collection,
  type CsvTable,
  type LinkedDatabaseDifference,
} from './notion-import-rows';

export type NotionImportItem = NotionImportRow & {
  path: string;
  name: string;
  kind: 'page' | 'database' | 'record';
  parent?: string;
  icon?: NotionPageIcon;
  body: JSONContent[];
  columns?: string[];
  rowIndex?: number;
  row?: boolean;
  collections?: Collection[];
  embeds?: DatabaseEmbed[];
  records?: string[];
  linkedBody?: string;
};
export type NotionImportPlan = {
  items: NotionImportItem[];
  files: Record<string, Uint8Array>;
  images: string[];
  attachments: {
    path: string;
    name: string;
    mimeType: string;
    subtype: FileSubtype;
  }[];
  warnings: string[];
  /** The planned fields of each database, by its path. */
  fields: Map<string, ReturnType<typeof planNotionFields>>;
  /** Columns kept as text because the export was ambiguous or unsupported. */
  fieldFallbacks: { path: string; name: string }[];
  /** Related rows that a page's values name and this ZIP does not hold. */
  relationsWithheld: ({ path: string } & Omit<WithheldRelation, 'row'>)[];
  linkedDatabaseViews: number;
  calloutDifferences?: { path: string; code: string }[];
  linkedDatabaseDifferences: {
    code: LinkedDatabaseDifference;
    path: string;
    table: number;
  }[];
  /** Saved views for embedded databases, by the path their block targets. */
  embeddedViews: Map<
    string,
    { database: string } & NonNullable<EmbedPlacement<NotionImportItem>['view']>
  >;
  /** Sorts of each database's own table, by the database's path. */
  databaseSorts: ReturnType<typeof planDatabaseEmbeds>['databaseSorts'];
  databaseEmbedDifferences: DatabaseEmbedDifference[];
};
export type NotionImportMapping = {
  key: string;
  sourceId: string | null;
  destinationId: string;
  sourcePath: string;
  kind: 'database' | 'record';
  databaseId: string;
};
const LIMIT = 256 * 1024 * 1024;
const linkedDatabaseMessages: Record<LinkedDatabaseDifference, string> = {
  'linked-db-row-owners': 'The rows could not all be traced to one database.',
  'linked-db-row-coverage':
    'The table did not show the full set of source rows exactly once.',
  'linked-db-columns':
    'The columns or their order differed from the source database.',
  'linked-db-row-values':
    'The displayed values differed from the source records.',
};
export { parseNotionCsv } from './notion-import-html';

const hasIcon = (files: Record<string, Uint8Array>, path: string) =>
  Object.hasOwn(files, path) && !!iconMimeType(path, files[path]!.length);

const sameBytes = (left: Uint8Array, right: Uint8Array) =>
  left.length === right.length &&
  left.every((value, index) => value === right[index]);

export const previewNotionZip = (bytes: Uint8Array): NotionImportPlan => {
  if (bytes.length > LIMIT) throw new Error('ZIP must be smaller than 256 MB.');
  const seen = new Set<string>();
  let total = 0,
    count = 0;
  const unpack = (input: Uint8Array, depth = 0): Record<string, Uint8Array> => {
    if (depth > 3) throw new Error('ZIP wrapper nesting exceeds 3 levels.');
    const paths = new Set<string>();
    const files = unzipSync(input, {
      filter: (entry) => {
        const name = archivePath(entry.name);
        if (paths.has(name)) throw new Error('ZIP contains duplicate paths.');
        paths.add(name);
        total += entry.originalSize;
        if (++count > 10000 || total > LIMIT)
          throw new Error('ZIP expands beyond 256 MB or 10,000 files.');
        return (
          !name.endsWith('/') &&
          !name.startsWith('__MACOSX/') &&
          !name.split('/').at(-1)?.startsWith('.')
        );
      },
    });
    const entries = Object.entries(files);
    // Notion often wraps its HTML/Markdown export in Export-...-Part-1.zip.
    // Unwrap only a document-free envelope containing ZIP parts exclusively;
    // ZIP attachments referenced by a real page remain ordinary attachments.
    if (entries.length && entries.every(([name]) => /\.zip$/i.test(name))) {
      const merged: Record<string, Uint8Array> = Object.create(null);
      for (const [, part] of entries) {
        for (const [name, value] of Object.entries(unpack(part, depth + 1))) {
          const normalizedName = archivePath(name);
          if (Object.hasOwn(merged, normalizedName))
            throw new Error('ZIP parts contain duplicate paths.');
          merged[normalizedName] = value;
        }
      }
      return merged;
    }
    return files;
  };
  const files = unpack(bytes);
  const normalized: Record<string, Uint8Array> = Object.create(null);
  for (const [path, value] of Object.entries(files)) {
    const name = archivePath(path);
    if (seen.has(name)) throw new Error('ZIP contains duplicate paths.');
    seen.add(name);
    normalized[name] = value;
  }
  const warnings = new Set<string>([
    'Typed fields use evidence from confirmed HTML rows. Other fields retain text. Saved view settings, relations, permissions and history are not imported from ZIP.',
  ]);
  const items: NotionImportItem[] = [];
  const bodies = new Map<string, DocumentFragment>();
  const propertyTables = new Map<string, Element>();
  const csvs = new Map<string, CsvTable<NotionImportItem>['rows']>();
  const explicitAttachments = new Set<string>();
  const linkedBlocks = new Set<string>();
  // Download links and media sources disambiguate attachments named *.md or
  // *.csv from actual pages/databases. Merely being in the archive grants no
  // attachment placement; only references from document bodies are imported.
  for (const [path, value] of Object.entries(normalized)) {
    if (!/\.(html?|md)$/i.test(path)) continue;
    for (const target of scanNotionAttachments(
      document,
      path,
      strFromU8(value)
    )) {
      if (Object.hasOwn(normalized, target)) explicitAttachments.add(target);
    }
  }
  for (const [path, value] of Object.entries(normalized)) {
    if (explicitAttachments.has(path)) continue;
    if (/\.csv$/i.test(path)) {
      csvs.set(
        path,
        parseNotionCsv(strFromU8(value)).map((values) => ({ values }))
      );
      continue;
    }
    if (!/\.(html?|md)$/i.test(path)) continue;
    for (const href of readBlockLinks(strFromU8(value)))
      linkedBlocks.add(linkedBlockId(href)!);
    const {
      title,
      icon,
      fragment,
      row,
      properties,
      propertyTable,
      tableOfContents,
    } = parseNotionDocument(document, path, strFromU8(value));
    if (tableOfContents) warnings.add(tableOfContentsWarning);
    const importable =
      icon && ('emoji' in icon || hasIcon(normalized, icon.image));
    if (icon && !importable) warnings.add(missingIconsWarning);
    bodies.set(path, fragment);
    if (propertyTable) propertyTables.set(path, propertyTable);
    items.push({
      path,
      name: title,
      kind: 'page',
      body: [],
      row,
      ...(importable && { icon }),
      ...(properties.size && { properties }),
      collections: readCollections(fragment, path),
      embeds: readDatabaseEmbeds(fragment, path),
    });
  }
  const byPath = new Map(items.map((item) => [item.path, item]));
  const byStem = new Map<string, NotionImportItem | null>();
  const byNotionId = new Map<string, NotionImportItem | null>();
  for (const item of items) {
    const key = stem(item.path);
    byStem.set(key, byStem.has(key) ? null : item);
    const id = notionId(key);
    if (id) byNotionId.set(id, byNotionId.has(id) ? null : item);
  }
  const pageNamed = (path: string) =>
    byStem.has(stem(path))
      ? byStem.get(stem(path))
      : byStem.get(notionCsvFolderStem(path));
  // The page of a database and its table can have different names.
  const pagesById = databasePagesById(csvs.keys(), pageNamed, (id) =>
    byNotionId.get(id)
  );
  const aliases = new Map<string, NotionImportItem>();
  const csvTables: CsvTable<NotionImportItem>[] = [];
  for (const [path, rows] of csvs) {
    // Joined to the main CSV below, not a database of its own.
    if (
      /_all\.csv$/i.test(path) &&
      csvs.has(path.replace(/_all\.csv$/i, '.csv'))
    )
      continue;
    const local = pageNamed(path);
    const companion = local === undefined ? pagesById.get(path) : local;
    const database = companion ?? {
      path,
      name: cleanName(notionCsvFolderStem(path) + '.csv'),
      kind: 'database' as const,
      body: [],
    };
    database.kind = 'database';
    byPath.set(database.path, database);
    aliases.set(path, database);
    const all = csvs.get(path.replace(/\.csv$/i, '_all.csv'));
    csvTables.push({
      path,
      database,
      rows: all
        ? wholeNotionTable(
            rows.map(({ values }) => values),
            all.map(({ values }) => values)
          ).map((values) => ({ values }))
        : rows,
    });
  }
  const childPaths = new Map(
    Array.from(bodies, ([path, body]) => [
      path,
      readNotionChildPaths(body, path),
    ])
  );
  for (const [path, database] of unnamedRowFolders(byPath, csvTables, aliases))
    aliases.set(path, database);
  const folders = folderIndex(byPath, csvTables, aliases);
  const archiveDatabases = new Map<string, NotionImportItem | null>();
  for (const { path, database } of csvTables) {
    const id = notionId(notionCsvFolderStem(path));
    if (id)
      archiveDatabases.set(id, archiveDatabases.has(id) ? null : database);
  }
  const {
    bodies: rowBodies,
    references: rowReferences,
    differences,
  } = selectRowBodies(
    byPath,
    csvTables,
    childPaths,
    (source, href) => {
      const path = localPath(source, href);
      return (
        (path ? byPath.get(path) : undefined) ??
        byNotionId.get(
          (/^(?:[a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i.test(
            href
          )
            ? notionId(href)
            : ((path ? notionId(notionCsvFolderStem(path)) : undefined) ??
              linkedNotionId(href))) ?? ''
        )
      );
    },
    folders,
    { allowUnmarkedInlineChildren: true, pathAliases: aliases }
  );
  const heldBodies = new Set(differences.map(({ path }) => path));
  const attachRows = (database: NotionImportItem, rows: Collection['rows']) => {
    database.columns = rows[0]?.values ?? [];
    database.records = [];
    for (const [index, row] of rows.slice(1).entries()) {
      const linkedBody = rowReferences.get(row);
      const record = rowBodies.get(row) ?? {
        path: `${database.path}#row-${index}`,
        name: (linkedBody && byPath.get(linkedBody)?.name) || 'Untitled',
        body: [],
        linkedBody,
        kind: 'record' as const,
      };
      record.kind = 'record';
      record.name = row.values[0] || record.name;
      record.parent = database.path;
      record.values = row.values;
      record.rowIndex = index;
      byPath.set(record.path, record);
      database.records.push(record.path);
    }
  };
  for (const { database, rows } of csvTables) attachRows(database, rows);
  // A database exported as one HTML table is known by its page's own ID.
  const embeddableDatabases = new Map(archiveDatabases);
  let linkedDatabaseViews = 0;
  const linkedDatabaseDifferences: NotionImportPlan['linkedDatabaseDifferences'] =
    [];
  for (const item of [...byPath.values()]) {
    if (item.kind === 'database' || !item.collections?.length) continue;
    const elements = bodies
      .get(item.path)!
      .querySelectorAll('table.collection-content');
    for (const table of item.collections) {
      const element = elements[table.index]!;
      const wholeDatabase =
        table.standalone && item.kind === 'page' && !heldBodies.has(item.path);
      const declaration = table.ownerId
        ? archiveDatabases.get(table.ownerId)
        : undefined;
      const ownership = folders.folded.size
        ? linkedDatabaseOwner(
            table,
            item.path,
            byPath,
            folders,
            rowReferences,
            declaration ?? undefined,
            undefined,
            archiveDatabases,
            byNotionId
          )
        : undefined;
      if (ownership?.foldedFolder) {
        if (
          ownership.kind === 'database' &&
          ownership.database &&
          declaration !== null
        ) {
          element.setAttribute(
            'data-notion-import-database',
            ownership.database.path
          );
          element.setAttribute('data-notion-import-database-view', '');
          linkedDatabaseViews++;
          if (!matchLinkedDatabase(table, rowReferences, byPath)?.database)
            warnings.add(
              'An inline database view was restored as the whole source database.'
            );
        } else {
          warnings.add(
            'An inline database view with unclear ownership was kept as an ordinary table.'
          );
        }
        continue;
      }
      if (!wholeDatabase) {
        const linked = matchLinkedDatabase(table, rowReferences, byPath);
        if (linked?.database) {
          element.setAttribute(
            'data-notion-import-database',
            linked.database.path
          );
          element.setAttribute('data-notion-import-database-view', '');
          linkedDatabaseViews++;
          continue;
        }
        if (linked?.code) {
          linkedDatabaseDifferences.push({
            code: linked.code,
            path: item.path,
            table: table.index + 1,
          });
        }
      }
      const database: NotionImportItem = wholeDatabase
        ? item
        : {
            path: `${item.path}#inline-db-${table.index}`,
            name: table.name || `${item.name} database ${table.index + 1}`,
            kind: 'database',
            parent: item.path,
            body: [],
          };
      database.kind = 'database';
      byPath.set(database.path, database);
      attachRows(database, table.rows);
      const ownId = wholeDatabase ? notionId(stem(item.path)) : undefined;
      if (ownId && (!table.ownerId || table.ownerId === ownId)) {
        const known = embeddableDatabases.get(ownId);
        embeddableDatabases.set(
          ownId,
          known === undefined || known === database ? database : null
        );
      }
      if (!wholeDatabase) {
        element.setAttribute('data-notion-import-database', database.path);
      }
    }
  }
  const planned = [...byPath.values()];
  if (!planned.length)
    throw new Error(
      'No HTML, Markdown or CSV documents were found in this ZIP.'
    );
  if (planned.length > 2000)
    throw new Error('Import supports up to 2,000 pages and rows at a time.');
  // The fields are planned once, here, because planning generates the field
  // and option IDs that both the database and its records must carry. The
  // CLI migration plans them in the same place, from the same evidence.
  const fields = new Map<string, ReturnType<typeof planNotionFields>>();
  const fieldFallbacks: NotionImportPlan['fieldFallbacks'] = [];
  const relationsWithheld: NotionImportPlan['relationsWithheld'] = [];
  const resolvePage = (base: string, href: string) => {
    const local = byPath.get(localPath(base, href) ?? '');
    if (local) return local;
    const id = linkedNotionId(href) ?? archiveLinkId(base, href) ?? '';
    const item = byNotionId.get(id) ?? archiveDatabases.get(id);
    return item && byPath.get(item.path) === item ? item : undefined;
  };
  const rollupNames = readRollupNames(
    planned,
    readRelationTargets,
    (base, href) => !!resolvePage(base, href)
  );
  for (const item of planned) {
    if (item.kind !== 'database') continue;
    const rows = (item.records ?? []).map((path) => byPath.get(path)!);
    fields.set(
      item.path,
      planNotionFields(
        item.columns ?? [],
        rows,
        warnings,
        item.name,
        (name) => fieldFallbacks.push({ path: item.path, name }),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        ({ row, name, value, target, reason }) => {
          relationsWithheld.push({
            path: row.path ?? item.path,
            name,
            value,
            target,
            reason,
          });
          warnings.add(relationsWithheldWarning);
        },
        rollupNames
      )
    );
  }
  const embedded = resolveDatabaseEmbeds(planned, embeddableDatabases);
  for (const [path, item] of aliases) byPath.set(path, item);
  const { blocks, references, attachments, calloutDifferences } =
    readNotionBlocks({
      document,
      byPath,
      hasFile: (path) => Object.hasOwn(normalized, path),
      hasIcon: (path) => hasIcon(normalized, path),
      warnings,
      resolvePage,
      linkedBlocks,
    });
  // Only the immediate, uniquely owned directory is stronger evidence than
  // the database's own block. A distant ancestor must not displace a row home.
  for (const item of planned) {
    if (item.kind !== 'database' || item.parent) continue;
    const owners = planned.filter(
      (candidate) =>
        candidate !== item &&
        stem(candidate.path) === dir(item.path).slice(0, -1)
    );
    if (owners.length === 1) item.parent = owners[0]!.path;
  }
  placeDatabasesAtHome(embedded.resolved, byPath, embedded.differences);
  for (const item of planned) {
    if (!item.parent) {
      const parents = planned
        .filter(
          (candidate) =>
            candidate !== item &&
            item.path.startsWith(`${stem(candidate.path)}/`) &&
            (candidate.kind !== 'record' || item.kind === 'database') &&
            (item.kind !== 'page' || candidate.kind !== 'database')
        )
        .sort((a, b) => b.path.length - a.path.length);
      item.parent = parents[0]?.path;
      if (
        item.kind === 'page' &&
        planned.some(
          (candidate) =>
            candidate.kind === 'database' &&
            item.path.startsWith(`${stem(candidate.path)}/`)
        )
      )
        warnings.add(
          'A row body could not be matched uniquely to CSV data and is retained as a separate page.'
        );
    }
  }
  const uncertain = restoreNotionChildParents(childPaths, byPath, warnings);
  for (const item of planned) {
    if (item.row) uncertain.add(item.path);
  }
  const unresolved = new Set(unresolvedNotionParents(planned, uncertain));
  // A database has no document. What its page held besides the table stays on
  // a page of the same name beside it.
  const databaseTexts = new Map<string, NotionImportItem>();
  for (const item of [...planned]) {
    const body = item.kind === 'database' ? bodies.get(item.path) : undefined;
    if (!body || !readDatabasePage(body, item)) continue;
    const text: NotionImportItem = {
      path: item.path + '#text',
      name: item.name,
      kind: 'page',
      body: [],
      parent: item.parent,
    };
    planned.push(text);
    databaseTexts.set(text.path, item);
    if (unresolved.has(item.path)) unresolved.add(text.path);
  }
  if (planned.length > 2000)
    throw new Error('Import supports up to 2,000 pages and rows at a time.');
  const embeds = planDatabaseEmbeds(embedded.resolved, fields);
  const embeddedViews: NotionImportPlan['embeddedViews'] = new Map();
  for (const { item, embed, database, native, view } of embeds.placements) {
    const element = bodies
      .get(item.path)!
      .querySelectorAll(databaseEmbedSelector)[embed.index]!;
    element.setAttribute(
      'data-notion-import-database',
      view?.path ?? database.path
    );
    if (native) continue;
    element.setAttribute('data-notion-import-database-view', '');
    linkedDatabaseViews++;
    if (view) {
      byPath.set(view.path, database);
      embeddedViews.set(view.path, { database: database.path, ...view });
    }
  }
  // Resolve every structural parent before interpreting page links. Backlinks,
  // self-links and repeated links must not become cyclic/duplicate native nodes.
  let rowValuePages = 0;
  for (const item of planned) {
    const source = databaseTexts.get(item.path)?.path ?? item.path;
    const body = bodies.get(source);
    if (body && item.kind !== 'database') {
      item.body = blocks(body.childNodes, source);
      const values =
        item.kind === 'page' && item.row
          ? rowValuesTable(document, propertyTables.get(item.path) ?? null, {
              hasPage: (href) => !!resolvePage(item.path, href),
              rollupNames,
              onRelationWithheld: (withheld) => {
                relationsWithheld.push({ path: item.path, ...withheld });
                warnings.add(relationsWithheldWarning);
              },
            })
          : null;
      if (values) {
        item.body.unshift(...blocks([values], item.path));
        rowValuePages++;
      }
    } else if (item.kind === 'record' && !body) {
      const db = byPath.get(item.parent!);
      const position = db?.columns?.indexOf('Body') ?? -1;
      if (position >= 0 && item.values?.[position])
        item.body = [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: item.values[position]! }],
          },
        ];
      if (item.linkedBody)
        item.body.push({
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: 'Open original record',
              marks: [
                { type: 'link', attrs: { href: 'import:' + item.linkedBody } },
              ],
            },
          ],
        });
    }
  }
  if (rowValuePages) warnings.add(rowValuesWarning(rowValuePages));
  if (unresolved.size) {
    for (const item of planned)
      if (unresolved.has(item.path))
        item.parent = unresolvedNotionParentPage.path;
    planned.push({ ...unresolvedNotionParentPage, kind: 'page', body: [] });
    warnings.add(
      `Items with unresolved parents go under "${unresolvedNotionParentPage.name}" (${unresolved.size} total).`
    );
  }
  return {
    items: planned,
    files: normalized,
    images: [...references],
    attachments: [...attachments.values()],
    warnings: [...warnings],
    fields,
    fieldFallbacks,
    relationsWithheld,
    linkedDatabaseViews,
    linkedDatabaseDifferences,
    embeddedViews,
    databaseSorts: embeds.databaseSorts,
    databaseEmbedDifferences: [...embedded.differences, ...embeds.differences],
    ...(calloutDifferences.length && { calloutDifferences }),
  };
};

export function notionZipPreviewReport(
  plan: NotionImportPlan,
  destination: {
    workspaceId: string;
    parentId: string;
    createWrapper?: boolean;
  }
) {
  const differences = [
    ...(plan.calloutDifferences ?? []).map(({ path, code }) => ({
      code,
      source: { path },
      message: 'Unsupported Callout decoration or structure; content retained.',
    })),
    ...plan.linkedDatabaseDifferences.map(({ code, path, table }) => ({
      code,
      source: { path },
      setting: `Embedded table ${table}`,
      message: `Copied the exported table. ${linkedDatabaseMessages[code]}`,
    })),
    ...plan.databaseEmbedDifferences.map(({ code, path, setting }) => ({
      code,
      source: { path },
      setting,
      message: databaseEmbedMessages[code],
    })),
    ...plan.fieldFallbacks.map(({ path, name }) => ({
      code: 'zip-field-kept-as-text',
      source: { path },
      setting: name,
    })),
    ...relationDifferences(plan.relationsWithheld),
    ...plan.warnings.map((message) => ({ code: 'zip-warning', message })),
  ];
  const countsByCode = new Map<string, number>();
  for (const { code } of differences)
    countsByCode.set(code, (countsByCode.get(code) ?? 0) + 1);

  return {
    schemaVersion: 1,
    mode: 'zip',
    runner: 'browser',
    phase: 'plan',
    status: 'planned',
    source: {},
    destination,
    counts: {
      pages: plan.items.filter(
        ({ kind, path }) =>
          kind === 'page' && path !== unresolvedNotionParentPage.path
      ).length,
      databases: plan.items.filter(({ kind }) => kind === 'database').length,
      records: plan.items.filter(({ kind }) => kind === 'record').length,
      attachments: plan.attachments.length,
    },
    linkedDatabaseViews: plan.linkedDatabaseViews,
    relationsWithheld: plan.relationsWithheld,
    relationsWithheldCount: plan.relationsWithheld.length,
    differenceCounts: Object.fromEntries(countsByCode),
    differences,
  };
}

export const importNotionPlan = async (
  plan: NotionImportPlan,
  options: {
    parentId: string;
    userId: string;
    accountId: string;
    workspaceId: string;
    createWrapper?: boolean;
    onProgress?: (done: number, total: number) => void;
    onRoot?: (id: string) => void;
    onMappings?: (mappings: NotionImportMapping[]) => void;
    onLogsQueued?: () => void;
    /** Pages with an icon that the app does not have or could not save. */
    onMissingIcons?: (names: string[]) => void;
  }
) => {
  const { userId } = options;
  const create = async (nodeId: string, attributes: NodeAttributes) => {
    const result = await window.colanode.executeMutation({
      type: 'node.create',
      userId,
      nodeId,
      attributes,
    });
    if (!result.success) throw new Error(result.error.message);
  };
  const createWrapper = options.createWrapper !== false;
  const rootId = createWrapper ? generateId(IdType.Page) : options.parentId;
  if (createWrapper) {
    await create(rootId, {
      type: 'page',
      parentId: options.parentId,
      name: 'Notion import',
    });
  }
  options.onRoot?.(rootId);
  const ids = new Map(
    plan.items.map((item) => [
      item.path,
      generateId(
        item.kind === 'database'
          ? IdType.Database
          : item.kind === 'record'
            ? IdType.Record
            : IdType.Page
      ),
    ])
  );
  // Known before any page is saved, as a link can lead to a later page.
  const linkedBlocks = new Map(
    plan.items.flatMap((item) =>
      findLinkedBlocks(item.body).map((block) => [
        block,
        { path: item.path, id: generateId(IdType.Block) },
      ])
    )
  );
  const viewIds = new Map<string, string>();
  for (const [path, { database }] of plan.embeddedViews) {
    ids.set(path, ids.get(database)!);
    viewIds.set(path, generateId(IdType.DatabaseView));
  }
  const columns = new Map<string, ReturnType<typeof planNotionFields>>();
  // Synthetic rows/inline databases have no archive entry. A real filename
  // may contain '#', so identity must use archive evidence rather than text.
  const sourceIdFor = (item: NotionImportItem) =>
    Object.hasOwn(plan.files, item.path)
      ? (notionId(stem(item.path).replace(/_all$/i, '')) ?? null)
      : null;
  const mappings = plan.items
    .filter((item) => item.kind === 'database' || item.kind === 'record')
    .map((item) => ({
      key: item.path,
      sourceId: sourceIdFor(item),
      destinationId: ids.get(item.path)!,
      sourcePath: item.path,
      kind: item.kind as 'database' | 'record',
      databaseId: ids.get(item.kind === 'database' ? item.path : item.parent!)!,
    }));
  options.onMappings?.(mappings);
  const rowOrder = new Map<string, string[]>();
  const orderedRows = plan.items
    .filter((item) => item.kind === 'record' && item.rowIndex !== undefined)
    .sort((left, right) => left.rowIndex! - right.rowIndex!);
  for (const item of orderedRows) {
    if (!item.parent) continue;
    const order = rowOrder.get(item.parent) ?? [];
    order.push(ids.get(item.path)!);
    rowOrder.set(item.parent, order);
  }
  const icons = new Map<string, Promise<string | null>>();
  const saveIcon = async (icon: NotionPageIcon) => {
    if ('emoji' in icon) {
      const skin = await window.colanode.executeQuery({
        type: 'emoji.get.by.unified',
        unified: icon.emoji,
      });
      return skin?.id ?? null;
    }
    const bytes = plan.files[icon.image]! as Uint8Array<ArrayBuffer>;
    const type = iconMimeType(icon.image, bytes.length)!;
    const uploaded = await window.colanode.executeMutation({
      type: 'avatar.upload',
      accountId: options.accountId,
      file: await window.colanode.saveTempFile(
        new File([bytes], 'icon.' + type.slice(6), { type })
      ),
    });
    return uploaded.success ? uploaded.output.id : null;
  };
  const missingIcons: string[] = [];
  const readIcon = (icon: NotionPageIcon) => {
    let key = 'emoji' in icon ? icon.emoji : icon.image;
    // Notion can write the same image once for each block that shows it.
    if ('image' in icon && !icons.has(key))
      key =
        [...icons.keys()].find(
          (path) =>
            Object.hasOwn(plan.files, path) &&
            sameBytes(plan.files[path]!, plan.files[icon.image]!)
        ) ?? key;
    // An icon must not stop the pages from being imported.
    if (!icons.has(key))
      icons.set(
        key,
        saveIcon(icon).catch(() => null)
      );
    return icons.get(key)!;
  };
  const avatarOf = async ({ icon, name }: NotionImportItem) => {
    if (!icon) return {};
    const avatar = await readIcon(icon);
    if (avatar) return { avatar };
    missingIcons.push(name);
    return {};
  };
  const pending = [...plan.items];
  const created = new Set<string>();
  while (pending.length) {
    const index = pending.findIndex(
      (item) => !item.parent || created.has(item.parent)
    );
    if (index < 0)
      throw new Error('The import hierarchy has an unresolved parent.');
    const item = pending.splice(index, 1)[0]!;
    const nodeId = ids.get(item.path)!;
    const parentId = ids.get(item.parent ?? '') ?? rootId;
    const avatar = await avatarOf(item);
    const sourceId = sourceIdFor(item);
    const metadata = sourceId
      ? {
          'notion.id': sourceId,
          'notion.url': 'https://www.notion.so/' + sourceId,
        }
      : undefined;
    if (item.kind === 'database') {
      const planned = plan.fields.get(item.path) ?? [];
      columns.set(item.path, planned);
      await create(nodeId, {
        type: 'database',
        name: item.name,
        ...avatar,
        ...(metadata ? { metadata } : {}),
        parentId,
        nameField: { name: item.columns?.[0] || 'Name' },
        fields: Object.fromEntries(
          planned.map(({ field }) => [field.id, field])
        ),
      });
      // Rows keep the exported order unless the view had a sort of its own.
      const order = (sorts?: Parameters<typeof savedSorts>[0]) =>
        sorts?.length
          ? { sorts: savedSorts(sorts) }
          : rowOrder.has(item.path) && {
              manualSort: true,
              manualRowOrder: rowOrder.get(item.path),
            };
      let viewIndex = 'a0';
      await create(generateId(IdType.DatabaseView), {
        type: 'database_view',
        parentId: nodeId,
        name: 'Default',
        layout: 'table',
        index: viewIndex,
        ...order(plan.databaseSorts.get(item.path)),
      });
      for (const [path, view] of plan.embeddedViews) {
        if (view.database !== item.path) continue;
        viewIndex = generateFractionalIndex(viewIndex, null);
        await create(viewIds.get(path)!, {
          type: 'database_view',
          parentId: nodeId,
          name: view.name,
          layout: 'table',
          index: viewIndex,
          inline: true,
          ...order(view.sorts),
        });
      }
    } else if (item.kind === 'record') {
      await create(nodeId, {
        type: 'record',
        name: item.name,
        ...avatar,
        ...(metadata ? { metadata } : {}),
        parentId,
        databaseId: parentId,
        fields: buildNotionRecordFields(columns.get(item.parent!) ?? [], item),
      });
    } else
      await create(nodeId, {
        type: 'page',
        name: item.name,
        ...avatar,
        parentId,
        ...(metadata ? { metadata } : {}),
      });
    created.add(item.path);
  }
  for (const databaseId of new Set(mappings.map((item) => item.databaseId))) {
    const runId = generateId(IdType.Job);
    const entries = mappings
      .filter((item) => item.databaseId === databaseId)
      .map(({ databaseId: _, ...entry }) => entry);
    for (let offset = 0; offset < entries.length; offset += 100) {
      const queued = await window.colanode.executeMutation({
        type: 'notion.migration',
        userId,
        action: 'zip-log.schedule',
        databaseId,
        runId,
        entries: entries.slice(offset, offset + 100),
      });
      if (!queued.success) throw new Error(queued.error.message);
    }
  }
  options.onLogsQueued?.();
  let done = 0;
  for (const item of plan.items) {
    if (item.kind !== 'database') {
      const nodeId = ids.get(item.path)!;
      const convert = async (source: JSONContent): Promise<JSONContent> => {
        const node: JSONContent = structuredClone(source);
        if (node.attrs?.importAttachmentPath || node.attrs?.importImagePath) {
          const path = String(
            node.attrs.importAttachmentPath ?? node.attrs.importImagePath
          );
          const metadata = plan.attachments.find((file) => file.path === path);
          let id: string;
          {
            const bytes = plan.files[path]!;
            const file = new File(
              [new Uint8Array(bytes)],
              metadata?.name ?? path.split('/').at(-1)!,
              { type: metadata?.mimeType ?? attachmentMime(path) }
            );
            const temp = await window.colanode.saveTempFile(file);
            const result = await window.colanode.executeMutation({
              type: 'file.create',
              userId,
              parentId: nodeId,
              tempFileId: temp.id,
            });
            if (!result.success) throw new Error(result.error.message);
            if (!result.output.id)
              throw new Error('An attachment could not be created.');
            id = result.output.id;
          }
          node.attrs = { id, ...readImageLayout(node.attrs) };
        } else if (node.attrs?.importTarget) {
          const id = ids.get(node.attrs.importTarget);
          const sourceViewId = viewIds.get(node.attrs.importTarget);
          node.attrs = node.attrs.importLinkedView
            ? {
                id: generateId(IdType.Block),
                inline: true,
                sourceDatabaseId: id,
                ...(sourceViewId && { sourceViewId }),
              }
            : { id, inline: node.attrs.inline };
        } else if (node.type !== 'text' && node.type !== 'hardBreak') {
          const { importBlockId, importIconPath, ...attrs } = node.attrs ?? {};
          if (importIconPath) {
            attrs.icon = await readIcon({ image: String(importIconPath) });
            if (!attrs.icon) missingIcons.push(item.name);
          }
          const linked = linkedBlocks.get(importBlockId);
          node.attrs = {
            ...attrs,
            id:
              linked?.path === item.path ? linked.id : generateId(IdType.Block),
          };
        }
        node.marks = node.marks?.map((mark) => {
          if (
            mark.type !== 'link' ||
            !String(mark.attrs?.href).startsWith('import:')
          )
            return mark;
          const path = String(mark.attrs!.href).slice(7);
          const block = linkedBlocks.get(mark.attrs!.importBlockId);
          return {
            ...mark,
            attrs: {
              href:
                `/${options.workspaceId}/${ids.get(path)}` +
                // A block that was not imported leaves a link to its page.
                (block?.path === path ? `#block=${block.id}` : ''),
            },
          };
        });
        if (node.content)
          node.content = await Promise.all(node.content.map(convert));
        return node;
      };
      const content = await Promise.all(item.body.map(convert));
      const blocks = mapContentsToBlocks(nodeId, content, new Map());
      const ydoc = new YDoc();
      const update = ydoc.update(richTextContentSchema, {
        type: 'rich_text',
        blocks,
      });
      if (update) {
        const result = await window.colanode.executeMutation({
          type: 'document.update',
          userId,
          documentId: nodeId,
          update: encodeState(update),
          form: BODY_FORM,
        });
        if (!result.success) throw new Error(result.error.message);
      }
    }
    options.onProgress?.(++done, plan.items.length);
  }
  if (missingIcons.length) options.onMissingIcons?.([...new Set(missingIcons)]);
  return rootId;
};
