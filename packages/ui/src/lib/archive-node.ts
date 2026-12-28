/** Archives an item with all it holds, or puts it back. */
export const setNodeArchived = async (
  userId: string,
  nodeId: string,
  archived: boolean
) => {
  const response = await window.colanode.executeMutation({
    type: 'node.archive',
    action: 'apply',
    userId,
    nodeId,
    archived,
  });
  if (!response.success) throw new Error(response.error.message);
};

/** How much is inside the item. */
export const countArchivedWith = async (userId: string, nodeId: string) => {
  const response = await window.colanode.executeMutation({
    type: 'node.archive',
    action: 'preview',
    userId,
    nodeId,
  });
  if (!response.success) throw new Error(response.error.message);
  if (response.output.action !== 'preview')
    throw new Error('Could not check this item.');
  return response.output.result.itemCount;
};
