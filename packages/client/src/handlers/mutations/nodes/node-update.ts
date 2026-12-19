import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import { MutationHandler } from '@colanode/client/lib/types';
import {
  NodeUpdateMutationInput,
  NodeUpdateMutationOutput,
} from '@colanode/client/mutations/nodes/node-update';

export class NodeUpdateMutationHandler
  extends WorkspaceMutationHandlerBase
  implements MutationHandler<NodeUpdateMutationInput>
{
  async handleMutation(
    input: NodeUpdateMutationInput
  ): Promise<NodeUpdateMutationOutput> {
    const workspace = this.getWorkspace(input.userId);
    const result = await workspace.nodes.updateNode(input.nodeId, (current) => {
      // The generic editor operates on complete snapshots from the UI.
      // A concurrent move may have changed the parent since that snapshot.
      // Parent changes are performed by the dedicated move operation.
      if ('parentId' in current && 'parentId' in input.attributes) {
        return { ...input.attributes, parentId: current.parentId };
      }
      return input.attributes;
    });

    return {
      success: result === 'success',
    };
  }
}
