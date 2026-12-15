import type { JSONContent } from '@tiptap/core';
import { strFromU8, unzipSync } from 'fflate';

import { mapContentsToBlocks } from '@colanode/client/lib';
import {
  generateId,
  generateFractionalIndex,
  IdType,
  richTextContentSchema,
  type NodeAttributes,
  type FileSubtype,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { attachmentMime } from '@colanode/ui/lib/notion-attachments';

import {
  archivePath,
  cleanName,
  dir,
  localPath,
  stem,
  parseNotionCsv,
  parseNotionDocument,
  readNotionBlocks,
  readNotionChildPaths,
  restoreNotionChildParents,
  scanNotionAttachments,
  unresolvedNotionParentPage,
  unresolvedNotionParents,
  notionId,
} from './notion-import-html';

export type NotionImportItem = {
  path: string;
  name: string;
  kind: 'page' | 'database' | 'record';
  parent?: string;
  body: JSONContent[];
  columns?: string[];
  values?: string[];
  rowIndex?: number;
  row?: boolean;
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
export { parseNotionCsv } from './notion-import-html';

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
    'CSV properties are imported as text. Views, relations, permissions and history are not imported.',
  ]);
  const items: NotionImportItem[] = [];
  const bodies = new Map<string, DocumentFragment>();
  const csvs = new Map<string, string[][]>();
  const explicitAttachments = new Set<string>();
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
      csvs.set(path, parseNotionCsv(strFromU8(value)));
      continue;
    }
    if (!/\.(html?|md)$/i.test(path)) continue;
    const { title, fragment, row } = parseNotionDocument(
      document,
      path,
      strFromU8(value)
    );
    bodies.set(path, fragment);
    items.push({ path, name: title, kind: 'page', body: [], row });
  }
  for (const [path, rows] of csvs) {
    // Notion sometimes includes an additional _all CSV beside the main CSV.
    if (
      /_all\.csv$/i.test(path) &&
      csvs.has(path.replace(/_all\.csv$/i, '.csv'))
    )
      continue;
    const html = items.find((item) => stem(item.path) === stem(path));
    const database = html ?? {
      path,
      name: cleanName(path),
      kind: 'database' as const,
      body: [],
    };
    database.kind = 'database';
    database.columns = rows[0] ?? [];
    if (!html) items.push(database);
    const bodyColumn = database.columns.indexOf('Body page');
    for (const [index, values] of rows.slice(1).entries()) {
      const explicitPath =
        bodyColumn >= 0 ? localPath(path, values[bodyColumn] ?? '') : null;
      const candidates = items.filter(
        (item) =>
          item.kind === 'page' &&
          dir(item.path) === `${stem(path)}/` &&
          cleanName(item.path) === values[0]
      );
      const record =
        items.find((item) => item.path === explicitPath) ??
        (candidates.length === 1 ? candidates[0] : undefined);
      if (record) {
        record.kind = 'record';
        record.name = values[0] || record.name;
        record.parent = database.path;
        record.values = values;
        record.rowIndex = index;
      } else
        items.push({
          path: `${path}#row-${index}`,
          name: values[0] || 'Untitled',
          kind: 'record',
          parent: database.path,
          values,
          rowIndex: index,
          body: [],
        });
    }
  }
  // HTML-only Notion exports can carry a native collection table rather than
  // a separate CSV. Convert it to the same preview model as CSV databases.
  for (const item of [...items]) {
    const body = bodies.get(item.path);
    const tables = Array.from(
      body?.querySelectorAll('table.collection-content') ?? []
    );
    if (!body || !tables.length || item.kind === 'database') continue;
    const remainder = body.cloneNode(true) as DocumentFragment;
    remainder
      .querySelectorAll('table.collection-content')
      .forEach((table) => table.remove());
    const wholeDatabase =
      tables.length === 1 &&
      !remainder.textContent?.trim() &&
      !remainder.querySelector('img,video,audio,iframe');
    for (const [tableIndex, table] of tables.entries()) {
      const sourceRows = Array.from(table.querySelectorAll('tr'));
      const rows = sourceRows.map((row) =>
        Array.from(row.querySelectorAll('th,td')).map(
          (cell) => cell.textContent?.trim() ?? ''
        )
      );
      if (!rows.length) continue;
      const database: NotionImportItem = wholeDatabase
        ? item
        : {
            path: `${item.path}#inline-db-${tableIndex}`,
            name:
              table.querySelector('caption')?.textContent?.trim() ||
              `${item.name} database ${tableIndex + 1}`,
            kind: 'database',
            parent: item.path,
            body: [],
          };
      database.kind = 'database';
      database.columns = rows[0];
      if (!wholeDatabase) {
        items.push(database);
        table.setAttribute('data-notion-import-database', database.path);
      }
      for (const [index, values] of rows.slice(1).entries()) {
        const link = sourceRows[index + 1]?.querySelector('a');
        const target = link
          ? localPath(item.path, link.getAttribute('href') ?? '')
          : null;
        const record = items.find((candidate) => candidate.path === target);
        if (record) {
          record.kind = 'record';
          record.name = values[0] || record.name;
          record.parent = database.path;
          record.values = values;
          record.rowIndex = index;
        } else
          items.push({
            path: `${database.path}#row-${index}`,
            kind: 'record',
            parent: database.path,
            name: values[0] || 'Untitled',
            values,
            rowIndex: index,
            body: [],
          });
      }
    }
  }
  if (!items.length)
    throw new Error(
      'No HTML, Markdown or CSV documents were found in this ZIP.'
    );
  if (items.length > 2000)
    throw new Error('Import supports up to 2,000 pages and rows at a time.');
  const byPath = new Map(items.map((item) => [item.path, item]));
  for (const [path] of csvs) {
    const paired = items.find(
      (item) => item.kind === 'database' && stem(item.path) === stem(path)
    );
    if (paired) byPath.set(path, paired);
  }
  const { blocks, references, attachments } = readNotionBlocks({
    document,
    byPath,
    hasFile: (path) => Object.hasOwn(normalized, path),
    warnings,
  });
  for (const item of items) {
    if (!item.parent) {
      const parents = items
        .filter(
          (candidate) =>
            candidate !== item &&
            item.path.startsWith(`${stem(candidate.path)}/`) &&
            candidate.kind !== 'record' &&
            (item.kind !== 'page' || candidate.kind !== 'database')
        )
        .sort((a, b) => b.path.length - a.path.length);
      item.parent = parents[0]?.path;
      if (
        item.kind === 'page' &&
        items.some(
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
  const uncertain = restoreNotionChildParents(
    new Map(
      Array.from(bodies, ([path, body]) => [
        path,
        readNotionChildPaths(body, path),
      ])
    ),
    byPath,
    warnings
  );
  for (const item of items) {
    if (item.row) uncertain.add(item.path);
  }
  const unresolved = new Set(unresolvedNotionParents(items, uncertain));
  // Resolve every structural parent before interpreting page links. Backlinks,
  // self-links and repeated links must not become cyclic/duplicate native nodes.
  for (const item of items) {
    const body = bodies.get(item.path);
    if (body && item.kind !== 'database')
      item.body = blocks(body.childNodes, item.path);
    else if (item.kind === 'record' && !body) {
      const db = byPath.get(item.parent!);
      const position = db?.columns?.indexOf('Body') ?? -1;
      if (position >= 0 && item.values?.[position])
        item.body = [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: item.values[position]! }],
          },
        ];
    }
  }
  if (unresolved.size) {
    for (const path of unresolved)
      byPath.get(path)!.parent = unresolvedNotionParentPage.path;
    items.push({ ...unresolvedNotionParentPage, kind: 'page', body: [] });
    warnings.add(
      `Items with unresolved parents go under "${unresolvedNotionParentPage.name}" (${unresolved.size} total).`
    );
  }
  return {
    items,
    files: normalized,
    images: [...references],
    attachments: [...attachments.values()],
    warnings: [...warnings],
  };
};

export const importNotionPlan = async (
  plan: NotionImportPlan,
  options: {
    parentId: string;
    userId: string;
    workspaceId: string;
    onProgress?: (done: number, total: number) => void;
    onRoot?: (id: string) => void;
    onMappings?: (mappings: NotionImportMapping[]) => void;
    onLogsQueued?: () => void;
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
  const rootId = generateId(IdType.Page);
  await create(rootId, {
    type: 'page',
    parentId: options.parentId,
    name: 'Notion import',
  });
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
  const columns = new Map<string, string[]>();
  const mappings = plan.items
    .filter((item) => item.kind === 'database' || item.kind === 'record')
    .map((item) => ({
      key: item.path,
      sourceId: notionId(stem(item.path).replace(/_all$/i, '')) ?? null,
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
    if (item.kind === 'database') {
      const fields = (item.columns ?? []).map((_, index) =>
        index === 0 ? 'name' : generateId(IdType.Field)
      );
      columns.set(item.path, fields);
      let previousIndex: string | null = null;
      const definitions = fields.slice(1).map((id, index) => {
        previousIndex = generateFractionalIndex(previousIndex, null);
        return [
          id,
          {
            id,
            type: 'text' as const,
            name: item.columns![index + 1] || `Column ${index + 2}`,
            index: previousIndex,
          },
        ] as const;
      });
      await create(nodeId, {
        type: 'database',
        name: item.name,
        parentId,
        nameField: { name: item.columns?.[0] || 'Name' },
        fields: Object.fromEntries(definitions),
      });
      await create(generateId(IdType.DatabaseView), {
        type: 'database_view',
        parentId: nodeId,
        name: 'Default',
        layout: 'table',
        index: 'a0',
        ...(rowOrder.has(item.path) && {
          manualSort: true,
          manualRowOrder: rowOrder.get(item.path),
        }),
      });
    } else if (item.kind === 'record') {
      const fields = columns.get(item.parent!) ?? [];
      await create(nodeId, {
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
      });
    } else await create(nodeId, { type: 'page', name: item.name, parentId });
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
          node.attrs = { id };
        } else if (node.attrs?.importTarget) {
          node.attrs = {
            id: ids.get(node.attrs.importTarget),
            inline: node.attrs.inline,
          };
        } else if (node.type !== 'text' && node.type !== 'hardBreak')
          node.attrs = { ...node.attrs, id: generateId(IdType.Block) };
        node.marks = node.marks?.map((mark) => {
          if (
            mark.type !== 'link' ||
            !String(mark.attrs?.href).startsWith('import:')
          )
            return mark;
          const target = ids.get(String(mark.attrs!.href).slice(7));
          return {
            ...mark,
            attrs: { href: `/${options.workspaceId}/${target}` },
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
        });
        if (!result.success) throw new Error(result.error.message);
      }
    }
    options.onProgress?.(++done, plan.items.length);
  }
  return rootId;
};
