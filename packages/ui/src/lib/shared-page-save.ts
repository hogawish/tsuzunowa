import { isEqual, isNil, isPlainObject, omitBy, mapValues } from 'lodash-es';

import {
  MutationErrorCode,
  type MutationResult,
  type PageShareMutationInput,
  type SharedPage,
  type SharedRecordView,
} from '@colanode/client/mutations';
import type { RichTextContent } from '@colanode/core';

/** Blocks that show another item. They are not part of what is saved. */
export const referenceTypes = new Set(['page', 'database', 'file']);

const ATTEMPTS = 3;

/** Not saved, and it can be tried again without the person. */
export class NotSavedYetError extends Error {}

/** Whether the server said no, and not that it could not be asked. */
export const isRefused = (
  result: MutationResult<PageShareMutationInput>
): boolean =>
  !result.success &&
  result.error?.code === MutationErrorCode.SharedItemUnavailable;

/** Null when the server refuses it, undefined when nobody knows. */
export const readSharedPage = async (
  userId: string,
  pageId: string
): Promise<SharedPage | null | undefined> => {
  try {
    const result = await window.colanode.executeMutation({
      type: 'page.share',
      action: 'read',
      userId,
      pageId,
    });
    return result.success && result.output.action === 'read'
      ? result.output.page
      : isRefused(result)
        ? null
        : undefined;
  } catch {
    return undefined;
  }
};

/** Without what is only left out, which the server may write another way. */
const bare = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(bare);
  if (!isPlainObject(value)) return value;
  return omitBy(
    mapValues(value as Record<string, unknown>, bare),
    (part) => isNil(part) || (isPlainObject(part) && isEqual(part, {}))
  );
};

const holds = (page: Pick<SharedPage, 'content'>, content: RichTextContent) =>
  isEqual(
    bare(
      omitBy(page.content?.blocks ?? {}, ({ type }) => referenceTypes.has(type))
    ),
    bare(content.blocks)
  );

export type SavedBody = { revision: string | null; locked: boolean };

/**
 * Saves the body on the server. Without an answer nobody knows whether it was
 * saved, so the server is asked what it has: it is done, it is sent again, or
 * someone else has changed the page and nothing of theirs is written over.
 */
export const saveSharedPage = async (
  userId: string,
  pageId: string,
  content: RichTextContent,
  revision: string | null,
  rootId?: string,
  databaseId?: string
): Promise<SavedBody> => {
  let message = 'Could not save the page.';
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    try {
      const result = await window.colanode.executeMutation({
        type: 'page.share',
        action: 'edit',
        userId,
        pageId,
        content,
        revision,
        rootId,
        databaseId,
      });
      if (!result.success) message = result.error.message;
      else if (
        result.output.action === 'edit' &&
        result.output.revision !== undefined
      )
        return {
          revision: result.output.revision,
          locked: !!result.output.locked,
        };
    } catch (error) {
      if (error instanceof Error) message = error.message;
    }

    const record =
      rootId && databaseId
        ? await readSharedRecord(userId, pageId, rootId, databaseId)
        : null;
    const page = databaseId
      ? record && { ...record, locked: false, canEdit: record.canEditBody }
      : await readSharedPage(userId, pageId);
    if (!page) throw new NotSavedYetError(message);
    if (holds(page, content))
      return { revision: page.revision, locked: !!page.locked };
    if (page.revision !== revision)
      throw new Error(
        'Someone else changed this page in the meantime. Copy your changes and reload the page.'
      );
    if (!page.canEdit && !page.locked)
      throw new Error('You cannot edit this page any more. Copy your changes.');
  }
  throw new Error(message);
};

export const readSharedRecord = async (
  userId: string,
  pageId: string,
  rootId: string,
  databaseId: string
): Promise<SharedRecordView | null> => {
  try {
    const result = await window.colanode.executeMutation({
      type: 'page.share',
      action: 'read-shared-record',
      userId,
      pageId,
      rootId,
      databaseId,
    });
    return result.success && result.output.action === 'read-shared-record'
      ? result.output.record
      : null;
  } catch {
    return null;
  }
};
