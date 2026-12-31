import { mapNode } from '@colanode/client/lib/mappers';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import type { LocalFileNode, LocalNode } from '@colanode/client/types';
import {
  FileStatus,
  type PageExportChild,
  type PageExportSnapshot,
  type PageExportTransfer,
  richTextContentSchema,
  TRANSFER_ORIGIN_KEY,
} from '@colanode/core';

export const EXPORTED_TYPES = ['page', 'folder', 'database', 'record'] as const;

const isExported = (
  node: LocalNode
): node is Extract<LocalNode, { type: (typeof EXPORTED_TYPES)[number] }> =>
  (EXPORTED_TYPES as readonly string[]).includes(node.type);

/**
 * Reads one page for an export, as a server would answer it. The children
 * come all at once, because nothing has to travel.
 */
export const readLibraryExport = async (
  { account, database }: WorkspaceService,
  nodeId: string
): Promise<PageExportSnapshot> => {
  const read = (column: 'id' | 'parent_id') =>
    database
      .selectFrom('nodes')
      .selectAll()
      .where(column, '=', nodeId)
      .orderBy('id', 'asc')
      .execute();
  const [row] = await read('id');
  const node = row && mapNode(row);
  if (!node || !isExported(node))
    throw new Error('This item is no longer in the library.');
  const below = (await read('parent_id')).map(mapNode);

  const document = await database
    .selectFrom('documents')
    .select('content')
    .where('id', '=', nodeId)
    .executeTakeFirst();
  const parsed = richTextContentSchema.safeParse(
    document && JSON.parse(document.content)
  );
  const content = parsed.success ? parsed.data : null;

  const root = node.rootId === nodeId ? null : await readRoot(database, node);
  const order = root?.type === 'space' ? root.children : null;
  const children = below.flatMap((child): PageExportChild[] => {
    if (!isExported(child)) return [];
    if (
      child.type === 'record' &&
      (node.type !== 'database' || child.databaseId !== nodeId)
    )
      return [];
    const index = order?.[child.id]?.index;
    return [
      {
        id: child.id,
        name: child.name ?? 'Untitled',
        kind: child.type,
        ...(index && { index }),
      },
    ];
  });

  const held = new Set<string>();
  for (const file of below) {
    if (file.type !== 'file') continue;
    const local = await database
      .selectFrom('local_files')
      .select('path')
      .where('id', '=', file.id)
      .executeTakeFirst();
    // One that is missing from the disk is then reported as unavailable.
    if (local && (await account.app.fs.exists(local.path))) held.add(file.id);
  }
  const files = below.filter(
    (file): file is LocalFileNode =>
      file.type === 'file' &&
      file.status === FileStatus.Ready &&
      held.has(file.id)
  );
  const inBody = files.filter(({ id }) => content?.blocks[id]?.type === 'file');
  const coverFileId = node.type === 'record' ? node.coverFileId : undefined;
  const originId = node.metadata?.[TRANSFER_ORIGIN_KEY];

  const transfer: PageExportTransfer = {
    ...(originId && { originId }),
    ...(node.avatar && { avatar: node.avatar }),
    ...(coverFileId && { coverFileId }),
    ...((node.type === 'page' || node.type === 'database') &&
      node.locked && { locked: true }),
    ...(node.type === 'database' && {
      views: below.flatMap((view) =>
        view.type === 'database_view' ? [view] : []
      ),
    }),
    createdAt: node.createdAt,
    updatedAt: node.updatedAt ?? null,
    files: files
      .filter(
        (file) =>
          node.type === 'folder' ||
          inBody.includes(file) ||
          (file.id === coverFileId && file.subtype === 'image')
      )
      .map(({ id, name, subtype, mimeType, size }) => ({
        id,
        name,
        subtype,
        mimeType,
        size,
      })),
  };
  return {
    id: nodeId,
    name: node.name ?? 'Untitled',
    kind: node.type,
    content,
    files: inBody.map(({ id, name, subtype, mimeType }) => ({
      id,
      name,
      subtype,
      mimeType,
    })),
    children,
    nextOffset: null,
    transfer,
    ...(node.type === 'database' && {
      fields: node.fields,
      nameField: node.nameField?.name ?? 'Name',
    }),
    ...(node.type === 'record' && {
      values: node.fields,
      metadata: {
        createdAt: node.createdAt,
        updatedAt: node.updatedAt ?? null,
        createdBy: node.createdBy,
        updatedBy: node.updatedBy ?? null,
      },
    }),
  };
};

/** A space of a library, with what an export says about it. */
export type LibrarySpace = {
  id: string;
  originId?: string;
  name: string;
  avatar?: string;
  description?: string;
  tags?: string[];
  createdAt: string;
  updatedAt: string | null;
  children: { id: string; index?: string; archived?: boolean }[];
  pageReferences?: string[];
  pages: PageExportChild[];
};

export const readLibrarySpaces = async ({
  database,
}: WorkspaceService): Promise<LibrarySpace[]> => {
  const rows = await database
    .selectFrom('nodes')
    .selectAll()
    .where('type', '=', 'space')
    .orderBy('id', 'asc')
    .execute();
  const spaces: LibrarySpace[] = [];
  for (const space of rows.map(mapNode)) {
    if (space.type !== 'space') continue;
    const below = await database
      .selectFrom('nodes')
      .selectAll()
      .where('parent_id', '=', space.id)
      .orderBy('id', 'asc')
      .execute();
    const originId = space.metadata?.[TRANSFER_ORIGIN_KEY];
    const references = Object.keys(space.pageReferences ?? {});
    spaces.push({
      id: space.id,
      ...(originId && { originId }),
      name: space.name,
      ...(space.avatar && { avatar: space.avatar }),
      ...(space.description && { description: space.description }),
      ...(space.tags && { tags: space.tags }),
      createdAt: space.createdAt,
      updatedAt: space.updatedAt ?? null,
      children: Object.values(space.children ?? {}).map(
        ({ id, index, archived }) => ({
          id,
          ...(index && { index }),
          ...(archived && { archived }),
        })
      ),
      ...(references.length > 0 && { pageReferences: references }),
      pages: below
        .map(mapNode)
        .flatMap((page) =>
          isExported(page) && page.type !== 'record'
            ? [{ id: page.id, name: page.name ?? 'Untitled', kind: page.type }]
            : []
        ),
    });
  }
  return spaces;
};

const readRoot = async (
  database: WorkspaceService['database'],
  { rootId }: LocalNode
): Promise<LocalNode | null> => {
  const row = await database
    .selectFrom('nodes')
    .selectAll()
    .where('id', '=', rootId)
    .executeTakeFirst();
  return row ? mapNode(row) : null;
};
