import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import { MutationHandler } from '@colanode/client/lib/types';
import {
  NodeDuplicateMutationInput,
  NodeDuplicateMutationOutput,
} from '@colanode/client/mutations/nodes/node-duplicate';

export class NodeDuplicateMutationHandler
  extends WorkspaceMutationHandlerBase
  implements MutationHandler<NodeDuplicateMutationInput>
{
  async handleMutation(
    input: NodeDuplicateMutationInput
  ): Promise<NodeDuplicateMutationOutput> {
    return this.getWorkspace(input.userId).nodeDuplicates.duplicate(
      input.nodeId,
      input.duplicateId,
      input.parentId
    );
  }
}
