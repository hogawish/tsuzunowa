import type { NodeTrashMutationOutput } from '@colanode/client/mutations';
import type {
  DeletedNode,
  DeletedNodeList,
  DeletedNodeListInput,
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
  <Action extends 'read' | 'restore' | 'delete-forever'>(action: Action) =>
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
