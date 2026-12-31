import {
  BODY_FORM,
  getIdType,
  IdType,
  richTextContentSchema,
  type FieldAttributes,
  type NodeAttributes,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

import { findLocalNodes } from './client';
import { formatMegabytes, transferLimits } from './format';
import { readBlockIcon } from './mapping';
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
  /** Why it stopped by itself, when the rest could no longer be written. */
  stopped?: string;
};

const reasonOf = (cause: unknown) =>
  cause instanceof Error && cause.message ? cause.message : 'Unknown reason.';

/** The columns are not the ones the preview was made for. */
export class ColumnsChangedError extends Error {
  constructor(public readonly fields: Record<string, FieldAttributes>) {
    super(
      'The columns of the database changed after the preview. Nothing was written. Check the preview again, then start.'
    );
  }
}

const readColumns = async (userId: string, databaseId: string) => {
  const [node] = await findLocalNodes(userId, [databaseId]);
  if (node?.type !== 'database')
    throw new Error('The database is not available any more.');
  return node.fields;
};

const prepareDatabase = async (
  userId: string,
  { databaseId, options, fields, differs }: NonNullable<TransferPlan['into']>,
  signal?: AbortSignal
) => {
  if (signal?.aborted) return;
  const now = await readColumns(userId, databaseId);
  // Stop may have been pressed during the read. Nothing is written after it.
  if (signal?.aborted) return;
  if (differs(now, 'preview')) throw new ColumnsChangedError(now);
  const columns = Object.entries(options).map(([id, added]) => ({
    id,
    name: now[id]!.name,
    type: fields[id]!.type,
    options: added,
  }));
  if (columns.length === 0) return;
  const added = await window.colanode.executeMutation({
    type: 'database.options.add',
    userId,
    databaseId,
    columns,
  });
  if (added.success) return;
  // It may have been refused because a column changed in that very moment.
  const latest = await readColumns(userId, databaseId);
  if (differs(latest, 'preview')) throw new ColumnsChangedError(latest);
  throw new Error(added.error.message);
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
    await prepareDatabase(userId, plan.into, options.signal);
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
    // An import can take minutes, and others go on working meanwhile.
    if (plan.into && item.parentId === plan.into.databaseId) {
      const now = await readColumns(userId, plan.into.databaseId).catch(
        () => null
      );
      if (options.signal?.aborted) {
        result.notTried = total - position;
        break;
      }
      if (!now || plan.into.differs(now, 'start')) {
        result.stopped = now
          ? 'The columns of the database changed during the import, so it stopped there.'
          : 'The database is not available any more, so the import stopped there.';
        result.notTried = total - position;
        break;
      }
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
          before: attributes,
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
        for (const block of Object.values(body.blocks)) {
          const image = readBlockIcon(block);
          if (!image) continue;
          const icon = icons.get(image) ?? null;
          block.attrs = { ...block.attrs, icon };
          if (!icon)
            result.notes.push({ code: 'icon-unavailable', item: name });
        }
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
            form: BODY_FORM,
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
