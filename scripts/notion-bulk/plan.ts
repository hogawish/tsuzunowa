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
} from '../../packages/ui/src/lib/notion-import-html';
import { documentText, type ArchiveFile } from './archive';
import { putMeta } from './checkpoint';
import { MUTATION_LIMIT, planDocument } from './document-updates';

type Collection = {
  index: number;
  standalone: boolean;
  name: string;
  rows: { values: string[]; href?: string; titleHref?: string }[];
  widths: (number | undefined)[];
};

type Item = {
  id: string;
  path: string;
  name: string;
  kind: 'page' | 'database' | 'record';
  parent?: string;
  html?: string;
  collections?: Collection[];
  inline?: Map<number, string>;
  columns?: string[];
  widths?: (number | undefined)[];
  records?: string[];
  values?: string[];
};

export type PlanSummary = {
  rootId: string;
  archiveEntries: number;
  pages: number;
  databases: number;
  records: number;
  tableViews: number;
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
};

function readCollections(fragment: DocumentFragment): Collection[] {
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
    const rows = Array.from(table.querySelectorAll('tr'));
    if (rows.length === 0) return [];
    return [
      {
        index,
        standalone,
        name: table.querySelector('caption')?.textContent?.trim() || '',
        widths: Array.from(rows[0]!.querySelectorAll('th,td')).map((cell) => {
          const value =
            cell
              .getAttribute('style')
              ?.match(/(?:^|;)\s*width\s*:\s*(\d+)px\s*(?:;|$)/i)?.[1] ??
            cell.getAttribute('width')?.match(/^(\d+)(?:px)?$/i)?.[1];
          const width = Number(value);
          return width >= 60 && width <= 1600 ? width : undefined;
        }),
        rows: rows.map((row) => {
          const titleCell = row.cells[0];
          const titleLinks = titleCell?.querySelectorAll('a[href]');
          const titleLink =
            titleLinks?.length === 1 ? titleLinks[0] : undefined;
          return {
            values: Array.from(
              row.querySelectorAll('th,td'),
              (cell) => cell.textContent?.trim() ?? ''
            ),
            href:
              row.querySelector('a[href]')?.getAttribute('href') ?? undefined,
            titleHref:
              titleLink &&
              titleLink.textContent?.trim() === titleCell?.textContent?.trim()
                ? (titleLink.getAttribute('href') ?? undefined)
                : undefined,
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
  maxFileBytes?: number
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
      maxFileBytes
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
  maxFileBytes?: number
): Promise<PlanSummary> {
  const rootId = generateId(IdType.Page);
  const warnings = new Set([
    'Database values are text. The imported table uses the exported column and row order. Other views, filters, formulas, relations, permissions and history require separate review.',
  ]);
  const totals: PlanSummary = {
    rootId,
    archiveEntries: archive.size,
    pages: 0,
    databases: 0,
    records: 0,
    tableViews: 0,
    attachments: 0,
    attachmentBytes: 0,
    rewrittenLinks: 0,
    largeDocuments: [],
    oversizedFiles: [],
    blockedDocuments: 0,
    warnings: [],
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
    const { title, fragment } = parseNotionDocument(document, path, text);
    const children = readNotionChildPaths(fragment, path);
    if (children.length) childPaths.set(path, children);
    items.set(path, {
      id: '',
      path,
      name: title,
      kind: 'page',
      html: path,
      collections: readCollections(fragment),
    });
  }
  for (const path of explicitAttachments) items.delete(path);

  const byStem = new Map<string, Item | null>();
  const rowBodies = new Map<string, Item[]>();
  const bodiesByNotionId = new Map<string, Item | null>();
  for (const item of items.values()) {
    const itemStem = stem(item.path);
    byStem.set(itemStem, byStem.has(itemStem) ? null : item);
    const key = dir(item.path) + '\0' + cleanName(item.path);
    const rows = rowBodies.get(key) ?? [];
    rows.push(item);
    rowBodies.set(key, rows);
    const id = notionId(itemStem);
    if (id) bodiesByNotionId.set(id, bodiesByNotionId.has(id) ? null : item);
  }

  const aliases = new Map<string, Item>();
  const csvTables: {
    path: string;
    database: Item;
    rows: Collection['rows'];
  }[] = [];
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

  // Resolve CSV claims before changing any page into a record. A title
  // match alone cannot identify a body in a flat export. Null marks a
  // contested body that must stay separate.
  type Row = Collection['rows'][number];
  const claims = new Map<Item, Row | null>();
  for (const { path, database, rows } of csvTables) {
    const columns = rows[0]?.values ?? [];
    const bodyColumn = columns.indexOf('Body page');
    const companion = database.collections?.find(
      (table) =>
        !!columns[0] &&
        table.standalone &&
        table.rows[0]?.values[0] === columns[0]
    );
    const companionLinks = new Map<string, string | undefined>();
    for (const row of companion?.rows.slice(1) ?? []) {
      const name = row.values[0]?.normalize('NFC') ?? '';
      companionLinks.set(
        name,
        companionLinks.has(name) ? undefined : row.titleHref
      );
    }
    const data = rows.slice(1);
    const titleCounts = new Map<string, number>();
    for (const row of data) {
      const name = row.values[0]?.normalize('NFC') ?? '';
      titleCounts.set(name, (titleCounts.get(name) ?? 0) + 1);
    }
    for (const row of data) {
      const name = row.values[0]?.normalize('NFC') ?? '';
      const folder = (rowBodies.get(stem(path) + '/\0' + name) ?? []).filter(
        (item) => item.kind === 'page'
      );
      const folderBody = folder.length === 1 ? folder[0] : undefined;
      const explicit = row.values[bodyColumn];
      const companionHref =
        name && titleCounts.get(name) === 1
          ? companionLinks.get(name)
          : undefined;
      const reference = explicit
        ? resolveBodyReference(path, explicit)
        : companionHref && resolveBodyReference(database.path, companionHref);
      const matched = reference || folderBody;
      if (matched?.kind === 'page' && folderBody && matched !== folderBody) {
        claims.set(folderBody, null);
        claims.set(matched, null);
        continue;
      }
      if (matched?.kind === 'page')
        claims.set(matched, claims.has(matched) ? null : row);
    }
  }
  const htmlRowBody = (source: string, row: Row, bodyColumn: number) =>
    items.get(
      localPath(source, row.href || row.values[bodyColumn] || '') ?? ''
    );
  // A separate HTML table can also claim the body. The companion table
  // for a CSV has already contributed its links and is skipped here.
  if (claims.size) {
    for (const item of items.values()) {
      if (item.kind === 'database') continue;
      for (const table of item.collections ?? []) {
        const bodyColumn = table.rows[0]?.values.indexOf('Body page') ?? -1;
        for (const row of table.rows.slice(1)) {
          const body = htmlRowBody(item.path, row, bodyColumn);
          if (body && body !== item && claims.has(body)) claims.set(body, null);
        }
      }
    }
  }
  const csvBodies = new Map<Row, Item>();
  for (const [body, row] of claims) if (row) csvBodies.set(row, body);

  let unpairedCsvRows = 0;
  function attachRows(
    database: Item,
    rows: Collection['rows'],
    csvPath?: string
  ) {
    database.columns = rows[0]?.values ?? [];
    database.kind = 'database';
    const bodyColumn = database.columns.indexOf('Body page');
    database.records = [];
    for (const [index, row] of rows.slice(1).entries()) {
      const matched = csvPath
        ? csvBodies.get(row)
        : htmlRowBody(database.html ?? database.path, row, bodyColumn);
      const item: Item =
        matched?.kind === 'page' && (csvPath || !claims.has(matched))
          ? matched
          : {
              id: '',
              path: database.path + '#row-' + index,
              kind: 'record',
              name: row.values[0] || 'Untitled',
            };
      if (csvPath && matched !== item) unpairedCsvRows++;
      if (matched && matched !== item)
        warnings.add(
          'A row body is linked more than once or is not an ordinary page. Its data row was preserved separately.'
        );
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

  for (const item of [...items.values()]) {
    if (item.kind === 'database') continue;
    for (const table of item.collections ?? []) {
      const database: Item =
        table.standalone && item.kind === 'page'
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
      if (database !== item) {
        items.set(database.path, database);
        item.inline ??= new Map();
        item.inline.set(table.index, database.path);
      }
    }
  }

  if (!items.size) throw new Error('No documents found in the archive.');
  const structural = new Map(
    [...items.values()]
      .filter((item) => item.html === item.path)
      .map((item) => [stem(item.path), item])
  );
  const notionPages = new Map<string, Item>();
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
      for (
        let prefix = dir(item.path);
        prefix;
        prefix = dir(prefix.slice(0, -1))
      ) {
        const candidate = structural.get(prefix.slice(0, -1));
        if (!candidate || candidate === item) continue;
        if (candidate.kind === 'database' && item.kind === 'page') {
          warnings.add(
            'An unmatched DB row body was retained as a separate page.'
          );
          continue;
        }
        item.parent = candidate.path;
        break;
      }
    }
  }
  for (const item of items.values()) {
    if (item.kind === 'database')
      item.records = item.records?.map((path) => items.get(path)!.id);
  }

  const byPath = new Map([...items, ...aliases]);
  restoreNotionChildParents(childPaths, byPath, warnings);
  const fieldIds = new Map<string, string[]>();
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const insert = db.prepare(
    'INSERT INTO nodes(id, path, parent_id, attrs) VALUES (?, ?, ?, ?)'
  );
  const insertFile = db.prepare(
    'INSERT INTO files(id, owner, path, size) VALUES (?, ?, ?, ?)'
  );

  const insertBody = db.prepare(
    'INSERT INTO body_updates(node_id, position, payload) VALUES (?, ?, ?)'
  );
  const add = (id: string, path: string, attrs: NodeAttributes) => {
    if (!('parentId' in attrs) || !attrs.parentId)
      throw new Error('Invalid planned parent.');
    insert.run(id, path, attrs.parentId, JSON.stringify(attrs));
  };

  async function visit(item: Item) {
    if (visited.has(item.path)) return;
    if (visiting.has(item.path))
      throw new Error('Cycle in the Notion page hierarchy.');
    visiting.add(item.path);
    const parent = item.parent ? items.get(item.parent) : undefined;
    if (parent) await visit(parent);
    const parentId = parent?.id ?? rootId;

    if (item.kind === 'database') {
      const fields = [
        'name',
        ...(item.columns?.slice(1) ?? []).map(() => generateId(IdType.Field)),
      ];
      fieldIds.set(item.path, fields);
      let index: string | null = null;
      add(item.id, item.path, {
        type: 'database',
        parentId,
        name: item.name,
        nameField: { name: item.columns?.[0] || 'Name' },
        fields: Object.fromEntries(
          fields.slice(1).map((id, i) => {
            index = generateFractionalIndex(index, null);
            return [
              id,
              {
                id,
                type: 'text',
                name: item.columns?.[i + 1] || 'Column ' + (i + 2),
                index,
              },
            ];
          })
        ),
      });
      const view = viewFor(item, fields);
      add(generateId(IdType.DatabaseView), item.path + '#table-view', view);
      totals.databases++;
      totals.tableViews++;
    } else {
      const fields = parent ? (fieldIds.get(parent.path) ?? []) : [];
      const attrs: NodeAttributes =
        item.kind === 'record'
          ? {
              type: 'record',
              name: item.name,
              parentId,
              databaseId: parentId,
              fields: Object.fromEntries(
                fields
                  .slice(1)
                  .map((id, index) => [
                    id,
                    { type: 'text', value: item.values?.[index + 1] ?? '' },
                  ])
              ),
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
          if (path) table.setAttribute('data-notion-import-database', path);
        }
        content = reader.blocks(fragment.childNodes, item.html);
      } else if (item.kind === 'record') {
        const column = parent?.columns?.indexOf('Body') ?? -1;
        const value = item.values?.[column];
        if (value)
          content = [
            { type: 'paragraph', content: [{ type: 'text', text: value }] },
          ];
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
            block.attrs = { id, inline: block.attrs?.inline };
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
    for (const item of items.values()) await visit(item);
    if (totals.blockedDocuments)
      warnings.add(
        'Some document metadata cannot fit in a bounded API update. The plan is complete, and apply is blocked until those documents can be migrated without loss.'
      );
    totals.warnings = [...warnings];
    putMeta(db, 'summary', totals);
    db.exec('COMMIT');
    return totals;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
