import type { NodeMoveCandidate } from '@colanode/client/mutations';
import { nodeMoveReasons } from '@colanode/ui/components/nodes/node-move-dialog';

/** Moves a page the way "Move to…" does, with the same checks on the server. */
export const moveNode = async (
  userId: string,
  nodeId: string,
  originalParentId: string,
  parentId: string
): Promise<void> => {
  const candidate: NodeMoveCandidate = {
    kind: 'parent',
    nodeId,
    originalParentId,
    parentId,
  };
  const preview = await window.colanode.executeMutation({
    type: 'node.move',
    action: 'preview',
    userId,
    candidate,
  });
  if (!preview.success) throw new Error(preview.error.message);
  if (preview.output.action !== 'preview')
    throw new Error('Could not preview move.');
  const { status, approval, details } = preview.output.result;
  if (status === 'already-applied') return;
  if (status !== 'ready' || !approval) {
    throw new Error(
      nodeMoveReasons[String(details.reason)] ??
        'This destination is unavailable.'
    );
  }

  const applied = await window.colanode.executeMutation({
    type: 'node.move',
    action: 'apply',
    userId,
    candidate,
    approval,
  });
  if (!applied.success) throw new Error(applied.error.message);
  if (
    applied.output.action !== 'apply' ||
    !['applied', 'already-applied'].includes(applied.output.result.status)
  )
    throw new Error('The move could not be confirmed.');
};
