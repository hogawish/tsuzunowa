import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import type { MutationHandler } from '@colanode/client/lib/types';
import type {
  NodeDuplicatePrepareMutationInput,
  NodeDuplicatePrepareMutationOutput,
} from '@colanode/client/mutations/nodes/node-duplicate-prepare';

export class NodeDuplicatePrepareMutationHandler
  extends WorkspaceMutationHandlerBase
  implements MutationHandler<NodeDuplicatePrepareMutationInput>
{
  async handleMutation(
    input: NodeDuplicatePrepareMutationInput
  ): Promise<NodeDuplicatePrepareMutationOutput> {
    const { nodeDuplicates } = this.getWorkspace(input.userId);
    return { waitFor: await nodeDuplicates.prepare(input.nodeIds) };
  }
}
