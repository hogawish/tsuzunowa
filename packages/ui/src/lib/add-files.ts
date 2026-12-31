import type { Editor } from '@tiptap/core';
import { toast } from 'sonner';

import type { TempFile } from '@colanode/client/types';
import { BEGUN_EARLIER } from '@colanode/ui/editor/unsaved-block';

const reasonOf = (error: unknown) =>
  error instanceof Error ? error.message : 'Something went wrong.';

/** Creates the file under a page, a folder or a record. */
export const createFile = async (
  userId: string,
  parentId: string,
  tempFile: TempFile
): Promise<string> => {
  const result = await window.colanode.executeMutation({
    type: 'file.create',
    userId,
    parentId,
    tempFileId: tempFile.id,
  });
  if (!result.success) throw new Error(result.error.message);
  if (!result.output.id) throw new Error('The file could not be created.');
  return result.output.id;
};

/** Thrown when there is no use in trying again from here. */
export class PageClosedError extends Error {
  constructor() {
    super('The page was closed before that. Open it and add the file again.');
  }
}

/**
 * Creates a file for a page and puts it into the text. One without the other
 * is of no use, so a file that finds no place is taken back.
 */
export const addFileToPage = async (
  editor: Editor,
  context: { userId: string; documentId: string },
  tempFile: TempFile,
  insert: (block: { type: 'file'; attrs: { id: string } }) => boolean
) => {
  if (editor.isDestroyed) throw new PageClosedError();
  const id = await createFile(context.userId, context.documentId, tempFile);
  try {
    if (editor.isDestroyed) throw new PageClosedError();
    if (!insert({ type: 'file', attrs: { id } }))
      throw new Error('There is no place for a file here.');
  } catch (error) {
    await window.colanode
      .executeMutation({
        type: 'node.delete',
        userId: context.userId,
        nodeId: id,
      })
      .catch(() => {});
    throw error;
  }
};

/** Where a file goes that is ready only after a while. */
export const insertAt = (editor: Editor, position: number) => {
  return (block: { type: 'file'; attrs: { id: string } }) =>
    editor
      .chain()
      .setMeta(BEGUN_EARLIER, true)
      .focus()
      .insertContentAt(Math.min(position, editor.state.doc.content.size), block)
      .run();
};

/**
 * Adds files one after the other. Those that could not be added are named, and
 * can be tried again without choosing them again.
 */
export const addFiles = async <T extends { name: string }>(
  files: T[],
  add: (file: T) => Promise<void>
): Promise<void> => {
  const failed: T[] = [];
  const reasons = new Set<string>();
  let canRetry = false;
  for (const file of files) {
    try {
      await add(file);
    } catch (error) {
      failed.push(file);
      reasons.add(reasonOf(error));
      if (!(error instanceof PageClosedError)) canRetry = true;
    }
  }
  if (failed.length === 0) return;
  toast.error(
    failed.length === 1
      ? `“${failed[0]!.name}” was not added.`
      : `${failed.length} files were not added.`,
    {
      description: [...reasons].join(' '),
      duration: Infinity,
      closeButton: true,
      ...(canRetry && {
        action: {
          label: 'Try again',
          onClick: () => void addFiles(failed, add),
        },
      }),
    }
  );
};
