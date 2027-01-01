import { toast } from 'sonner';

import type { NodeTrashMutationOutput } from '@colanode/client/mutations';
import {
  DELETED_NODE_BATCH,
  type DeletedNode,
  type DeletedNodeList,
  type DeletedNodeListInput,
  type DeletedNodeResult,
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
  <Action extends 'undo' | 'read'>(action: Action) =>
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
export const readTrashed = async (userId: string, nodeId: string) =>
  (await read(userId, nodeId)).result;

const runBatch = async (
  action: 'restore' | 'delete-forever',
  userId: string,
  nodeIds: string[]
) => {
  for (;;) {
    const answer = await window.colanode.executeMutation({
      type: 'node.trash',
      action,
      userId,
      nodeIds,
    });
    if (!answer.success) throw new Error(answer.error.message);
    const { result } = answer.output as { result: DeletedNodeResult[] | null };
    if (result?.length === 0) throw new Error('Something went wrong.');
    // Null while it is still going on.
    if (result) return result;
  }
};

const readReason = (error: unknown) =>
  (error instanceof Error && error.message) || 'Something went wrong.';

/** What is done stays done if something fails. Each has a result. */
const runOnAll =
  (action: 'restore' | 'delete-forever') =>
  async (
    userId: string,
    nodeIds: string[],
    onProgress?: (done: number) => void
  ): Promise<DeletedNodeResult[]> => {
    const results: DeletedNodeResult[] = [];
    let left = nodeIds;
    while (left.length > 0) {
      try {
        results.push(
          ...(await runBatch(action, userId, left.slice(0, DELETED_NODE_BATCH)))
        );
      } catch (error) {
        const message = readReason(error);
        return results.concat(
          left.map((nodeId) => ({
            nodeId,
            status: 'failed',
            movedTo: null,
            message,
          }))
        );
      }
      left = nodeIds.slice(results.length);
      onProgress?.(results.length);
    }
    return results;
  };

export const restoreAllTrashed = runOnAll('restore');
export const deleteAllForever = runOnAll('delete-forever');

export const restoreTrashed = async (userId: string, nodeId: string) => {
  const [result] = await restoreAllTrashed(userId, [nodeId]);
  if (result!.status === 'failed') throw new Error(result!.message!);
  return result!;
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
  const wait = () => (notice ??= toast.loading('Restoring…'));
  // What was not sent yet comes back at once, without the server. What is
  // being sent waits for the answer.
  const waiting = setTimeout(wait, 500);
  const answers: PromiseSettledResult<boolean>[] = [];
  while (answers.length < nodeIds.length)
    answers.push(
      ...(await Promise.allSettled(
        nodeIds
          .slice(answers.length, answers.length + DELETED_NODE_BATCH)
          .map(async (nodeId) => (await undo(userId, nodeId)).result)
      ))
    );
  clearTimeout(waiting);
  const reasons = answers.flatMap((answer) =>
    answer.status === 'rejected' ? [readReason(answer.reason)] : []
  );
  const deleted = nodeIds.filter((_, index) => {
    const answer = answers[index]!;
    return answer.status === 'fulfilled' && !answer.value;
  });
  let movedTo: DeletedNodeResult['movedTo'] = null;
  if (deleted.length > 0) {
    const id = wait();
    const results = await restoreAllTrashed(userId, deleted, (done) => {
      if (done < deleted.length)
        toast.loading(`Restoring… ${done}/${deleted.length}`, { id });
    });
    for (const result of results) {
      movedTo = result.movedTo ?? movedTo;
      if (result.status === 'failed') reasons.push(result.message!);
    }
  }
  if (notice !== undefined) toast.dismiss(notice);
  if (reasons.length > 0) {
    toast.error(
      nodeIds.length > 1
        ? `${reasons.length} of ${nodeIds.length} could not be restored. ${reasons[0]}`
        : reasons[0]
    );
  } else if (movedTo)
    toast.success(`Restored to “${movedTo.name || 'Untitled'}”`);
  return reasons.length === 0;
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
