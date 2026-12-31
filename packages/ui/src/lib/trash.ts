import { toast } from 'sonner';

import type { NodeTrashMutationOutput } from '@colanode/client/mutations';
import {
  type DeletedNode,
  type DeletedNodeList,
  type DeletedNodeListInput,
  type DeletedNodeRestoreResult,
  getIdType,
  IdType,
} from '@colanode/core';

export const listTrash = async (
  input: { userId: string } & DeletedNodeListInput
): Promise<DeletedNodeList> => {
  const result = await window.colanode.executeMutation({
    type: 'node.trash',
    action: 'list',
    ...input,
  });
  if (!result.success) throw new Error(result.error.message);
  return (result.output as { result: DeletedNodeList }).result;
};

const runOn =
  <Action extends 'undo' | 'read' | 'restore' | 'delete-forever'>(
    action: Action
  ) =>
  async (userId: string, nodeId: string) => {
    const result = await window.colanode.executeMutation({
      type: 'node.trash',
      action,
      userId,
      nodeId,
    });
    if (!result.success) throw new Error(result.error.message);
    return result.output as Extract<
      NodeTrashMutationOutput,
      { action: Action }
    >;
  };

const undo = runOn('undo');
const read = runOn('read');
const restore = runOn('restore');
export const deleteForever = runOn('delete-forever');
export const readTrashed = async (userId: string, nodeId: string) =>
  (await read(userId, nodeId)).result;
export const restoreTrashed = async (userId: string, nodeId: string) => {
  for (;;) {
    const { result } = await restore(userId, nodeId);
    // Null while it is still going on.
    if (result) return result;
  }
};

export const countDays = (days: number) =>
  `${days} ${days === 1 ? 'day' : 'days'}`;

export const restoreNote = (days: number, what = 'it') =>
  `You can restore ${what} from Trash for ${countDays(days)}.`;

/** Only what is in a Space is kept, and chat messages never are. */
export const isKeptWhenDeleted = (node: { id: string; rootId: string }) =>
  getIdType(node.id) !== IdType.Message &&
  getIdType(node.rootId) === IdType.Space;

const undoDeletion = async (userId: string, nodeIds: string[]) => {
  let notice: string | number | undefined;
  const wait = () => {
    notice ??= toast.loading('Restoring…');
  };
  // What was not sent yet comes back at once, without the server. What is
  // being sent waits for the answer.
  const waiting = setTimeout(wait, 500);
  const answers = await Promise.allSettled(
    nodeIds.map(async (nodeId) => (await undo(userId, nodeId)).result)
  );
  clearTimeout(waiting);
  const errors = answers.flatMap((answer) =>
    answer.status === 'rejected' ? [answer.reason as unknown] : []
  );
  const deleted = nodeIds.filter((_, index) => {
    const answer = answers[index]!;
    return answer.status === 'fulfilled' && !answer.value;
  });
  let movedTo: DeletedNodeRestoreResult['movedTo'] = null;
  if (deleted.length > 0) {
    wait();
    for (const nodeId of deleted) {
      try {
        movedTo = (await restoreTrashed(userId, nodeId)).movedTo ?? movedTo;
      } catch (error) {
        errors.push(error);
      }
    }
  }
  if (notice !== undefined) toast.dismiss(notice);
  if (errors.length > 0) {
    const [first] = errors;
    const reason =
      first instanceof Error ? first.message : 'Something went wrong.';
    toast.error(
      nodeIds.length > 1
        ? `${errors.length} of ${nodeIds.length} could not be restored. ${reason}`
        : reason
    );
  } else if (movedTo)
    toast.success(`Restored to “${movedTo.name || 'Untitled'}”`);
  return errors.length === 0;
};

/** Says what was deleted, and offers to take it back. */
export const offerUndo = (
  message: string,
  userId: string,
  nodeIds: string[],
  onUndone?: () => void
) =>
  toast.success(message, {
    duration: 10_000,
    action: {
      label: 'Undo',
      onClick: () =>
        void undoDeletion(userId, nodeIds).then((isDone) => {
          if (isDone) onUndone?.();
        }),
    },
  });

const SAME_MOMENT = 60_000;

/**
 * Puts together what one person deleted at one time in one place, such as the
 * rows selected in a table. The items are the newest first.
 */
export const groupTrash = (items: DeletedNode[]): DeletedNode[][] => {
  const groups: DeletedNode[][] = [];
  for (const item of items) {
    const group = groups.at(-1);
    const previous = group?.at(-1);
    if (
      previous?.parent &&
      previous.parent.id === item.parent?.id &&
      previous.type === item.type &&
      previous.deletedBy === item.deletedBy &&
      Date.parse(previous.deletedAt) - Date.parse(item.deletedAt) < SAME_MOMENT
    )
      group!.push(item);
    else groups.push([item]);
  }
  return groups;
};

export const nameTrash = (items: DeletedNode[]): string => {
  const { name, type, parent } = items[0]!;
  // Rows often have no name of their own. The table says more.
  if (items.length > 1 && type === 'record')
    return `${items.length} rows from ${parent?.name || 'Untitled'}`;
  const first = name || 'Untitled';
  return items.length > 1 ? `${first} and ${items.length - 1} more` : first;
};
