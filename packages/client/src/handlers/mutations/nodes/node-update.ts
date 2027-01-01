import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import { isStillBefore, mergeEdit } from '@colanode/client/lib/merge-edit';
import { MutationHandler } from '@colanode/client/lib/types';
import {
  NodeUpdateMutationInput,
  NodeUpdateMutationOutput,
} from '@colanode/client/mutations/nodes/node-update';
import { preserveFileUploadDigest, type NodeAttributes } from '@colanode/core';

// Without a connection there is nothing to wait for.
const CATCH_UP_LIMIT = 5000;

export class NodeUpdateMutationHandler
  extends WorkspaceMutationHandlerBase
  implements MutationHandler<NodeUpdateMutationInput>
{
  async handleMutation(
    input: NodeUpdateMutationInput
  ): Promise<NodeUpdateMutationOutput> {
    const workspace = this.getWorkspace(input.userId);
    const { before, unlessChangedSince } = input;
    if (unlessChangedSince) {
      const read = () =>
        workspace.database
          .selectFrom('nodes')
          .select(['root_id', 'updated_at', 'updated_by'])
          .where('id', '=', input.nodeId)
          .executeTakeFirst();
      const known = await read();
      if (known)
        await workspace.synchronizer.catchUp(known.root_id, CATCH_UP_LIMIT);
      const node = await read();
      if (
        !node ||
        (node.updated_by !== input.userId &&
          (node.updated_at ?? '') > unlessChangedSince)
      )
        return { success: true };
    }

    const result = await workspace.nodes.updateNode(input.nodeId, (current) => {
      if (
        unlessChangedSince &&
        !(before && isStillBefore(current, before, input.attributes))
      )
        return current;

      // The generic editor operates on complete snapshots from the UI.
      // A concurrent move may have changed the parent since that snapshot.
      // Parent changes are performed by the dedicated move operation.
      // Ordinary editors do not expose metadata. Preserve the current record
      // even when an older editor snapshot omitted it or has stale values.
      // Someone else may have changed other values since that snapshot, and a
      // change of theirs must not be taken for one made here.
      let attributes: NodeAttributes = {
        ...(input.before
          ? mergeEdit(current, input.before, input.attributes)
          : input.attributes),
        metadata: current.metadata,
      };
      if (current.type === 'file' && attributes.type === 'file')
        attributes = preserveFileUploadDigest(current, attributes);
      if ('parentId' in current && 'parentId' in attributes) {
        return { ...attributes, parentId: current.parentId };
      }
      return attributes;
    });

    return {
      success: result === 'success',
    };
  }
}
