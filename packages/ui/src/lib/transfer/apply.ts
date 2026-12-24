import {
  getIdType,
  IdType,
  richTextContentSchema,
  type DatabaseAttributes,
  type NodeAttributes,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

import { findLocalNodes } from './client';
import { formatMegabytes, transferLimits } from './format';
import type { ImportNote, PlannedItem, TransferPlan } from './plan';
import type { TransferArchive } from './read';

export type ImportFailure = {
  /** What did not arrive: the thing itself, or one part of it. */
  part: 'item' | 'inside' | 'view' | 'attachment' | 'cover' | 'body';
  name: string;
  item: string;
  reason: string;
};

export type ImportResult = {
  rootId: string | null;
  created: { pages: number; databases: number; rows: number; files: number };
  failures: ImportFailure[];
  notes: ImportNote[];
  /** Pages and rows not tried, because somebody stopped the import. */
  notTried: number;
};

const reasonOf = (cause: unknown) =>
  cause instanceof Error && cause.message ? cause.message : 'Unknown reason.';

const addMissingOptions = async (
  userId: string,
  { databaseId, options }: NonNullable<TransferPlan['into']>
) => {
  if (Object.keys(options).length === 0) return;
  // Read again, so that what changed since the preview is kept.
  const [node] = await findLocalNodes(userId, [databaseId]);
  if (node?.type !== 'database')
    throw new Error('The database is not available any more.');
  const attributes: DatabaseAttributes = {
    type: 'database',
    parentId: node.parentId,
    name: node.name,
    avatar: node.avatar,
    nameField: node.nameField,
    locked: node.locked,
    publicationId: node.publicationId,
    metadata: node.metadata,
    fields: { ...node.fields },
  };
  for (const [id, added] of Object.entries(options)) {
    const field = attributes.fields[id];
    if (field?.type !== 'select' && field?.type !== 'multi_select')
      throw new Error('A column changed meanwhile. Choose the file again.');
    attributes.fields[id] = {
      ...field,
      options: {
        ...field.options,
        ...Object.fromEntries(added.map((option) => [option.id, option])),
      },
    };
  }
  const updated = await window.colanode.executeMutation({
    type: 'node.update',
    userId,
    nodeId: databaseId,
    attributes,
  });
  if (!updated.success) throw new Error(updated.error.message);
  if (!updated.output.success)
    throw new Error('The options could not be added to the database.');
};

/**
 * Writes a plan one node after another, each one whole before the next. What
 * fails is written down and the rest goes on.
 */
export const applyTransfer = async (
  archive: TransferArchive,
  plan: TransferPlan,
  options: {
    userId: string;
    accountId: string;
    onRoot?: (id: string) => void;
    onProgress?: (done: number, total: number) => void;
    signal?: AbortSignal;
  }
): Promise<ImportResult> => {
  const { userId, accountId } = options;
  const result: ImportResult = {
    rootId: null,
    created: { pages: 0, databases: 0, rows: 0, files: 0 },
    failures: [],
    notes: [],
    notTried: 0,
  };
  const total = plan.items.length;
  if (plan.into) {
    // Rows name these options, so nothing is written unless they are there.
    await addMissingOptions(userId, plan.into);
    result.rootId = plan.into.databaseId;
    options.onRoot?.(result.rootId);
  }

  const save = async (path: string, name: string, type: string) => {
    const bytes = archive.readFile(path) as Uint8Array<ArrayBuffer>;
    return window.colanode.saveTempFile(new File([bytes], name, { type }));
  };

  const icons = new Map<string, string>();
  for (const icon of archive.manifest.icons) {
    if (options.signal?.aborted) break;
    try {
      const uploaded = await window.colanode.executeMutation({
        type: 'avatar.upload',
        accountId,
        file: await save(
          icon.path,
          `icon.${icon.mimeType.slice(6)}`,
          icon.mimeType
        ),
      });
      if (!uploaded.success) throw new Error(uploaded.error.message);
      icons.set(icon.id, uploaded.output.id);
    } catch {
      // Each page that used it is named below.
    }
  }

  const create = async (
    nodeId: string,
    source: NodeAttributes,
    itemName: string
  ) => {
    let attributes = source;
    if (
      'avatar' in source &&
      source.avatar &&
      getIdType(source.avatar) === IdType.Avatar
    ) {
      const { avatar, ...rest } = source;
      const icon = icons.get(avatar!);
      attributes = (
        icon ? { ...source, avatar: icon } : rest
      ) as NodeAttributes;
      if (!icon)
        result.notes.push({ code: 'icon-unavailable', item: itemName });
    }
    const created = await window.colanode.executeMutation({
      type: 'node.create',
      userId,
      nodeId,
      attributes,
    });
    if (!created.success) throw new Error(created.error.message);
    return attributes;
  };

  const addFiles = async (
    item: PlannedItem,
    fail: (part: ImportFailure['part'], name: string, cause: unknown) => void
  ) => {
    const fileIds = new Map<string, string>();
    for (const file of item.files) {
      try {
        const temp = await save(file.path, file.name, file.mimeType);
        const created = await window.colanode.executeMutation({
          type: 'file.create',
          userId,
          parentId: item.id,
          tempFileId: temp.id,
        });
        if (!created.success) throw new Error(created.error.message);
        if (!created.output.id) throw new Error('It could not be created.');
        fileIds.set(file.id, created.output.id);
        result.created.files++;
      } catch (cause) {
        fail('attachment', file.name, cause);
      }
    }
    return fileIds;
  };

  const missing = new Set<string>();
  for (const [position, item] of plan.items.entries()) {
    if (options.signal?.aborted) {
      result.notTried = total - position;
      break;
    }
    const { name, kind } = item.source;
    const fail = (
      part: ImportFailure['part'],
      partName: string,
      cause: unknown
    ) =>
      result.failures.push({
        part,
        name: partName,
        item: name,
        reason: reasonOf(cause),
      });

    if (missing.has(item.parentId)) {
      missing.add(item.id);
      fail('inside', name, new Error('What it is in could not be created.'));
      options.onProgress?.(position + 1, total);
      continue;
    }

    let attributes: NodeAttributes;
    try {
      attributes = await create(item.id, item.attributes, name);
    } catch (cause) {
      missing.add(item.id);
      fail('item', name, cause);
      options.onProgress?.(position + 1, total);
      continue;
    }
    if (kind === 'database') result.created.databases++;
    else if (kind === 'record') result.created.rows++;
    else result.created.pages++;
    if (position === 0 && !plan.into) {
      result.rootId = item.id;
      options.onRoot?.(item.id);
    }

    for (const view of item.views) {
      try {
        await create(view.id, view.attributes, name);
      } catch (cause) {
        fail('view', view.attributes.name, cause);
      }
    }

    const fileIds = await addFiles(item, fail);
    const cover =
      item.source.kind === 'record' && item.source.coverFileId
        ? fileIds.get(item.source.coverFileId)
        : undefined;
    if (cover && attributes.type === 'record') {
      try {
        const updated = await window.colanode.executeMutation({
          type: 'node.update',
          userId,
          nodeId: item.id,
          attributes: { ...attributes, coverFileId: cover },
        });
        if (!updated.success) throw new Error(updated.error.message);
        if (!updated.output.success) throw new Error('It could not be set.');
      } catch (cause) {
        fail('cover', name, cause);
      }
    }

    if (item.buildBody) {
      try {
        const body = item.buildBody(fileIds);
        result.notes.push(...body.notes);
        const update = new YDoc().update(richTextContentSchema, {
          type: 'rich_text',
          blocks: body.blocks,
        });
        if (update && update.length > transferLimits.bodyBytes)
          throw new Error(
            `The text is ${formatMegabytes(update.length)}, over the ${formatMegabytes(transferLimits.bodyBytes)} one page can be sent with.`
          );
        if (update) {
          const written = await window.colanode.executeMutation({
            type: 'document.update',
            userId,
            documentId: item.id,
            update: encodeState(update),
          });
          if (!written.success) throw new Error(written.error.message);
        }
      } catch (cause) {
        fail('body', name, cause);
      }
    }
    options.onProgress?.(position + 1, total);
  }
  return result;
};
