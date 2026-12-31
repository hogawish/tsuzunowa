import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import { MutationHandler } from '@colanode/client/lib/types';
import { fetchNode } from '@colanode/client/lib/utils';
import {
  NodeCreateMutationInput,
  NodeCreateMutationOutput,
} from '@colanode/client/mutations/nodes/node-create';

export class NodeCreateMutationHandler
  extends WorkspaceMutationHandlerBase
  implements MutationHandler<NodeCreateMutationInput>
{
  async handleMutation(
    input: NodeCreateMutationInput
  ): Promise<NodeCreateMutationOutput> {
    const workspace = this.getWorkspace(input.userId);
    // Asked for again, because the answer to the first time was lost.
    if (!(await fetchNode(workspace.database, input.nodeId)))
      await workspace.nodes.insertNode(input.nodeId, input.attributes);

    return {
      success: true,
    };
  }
}
