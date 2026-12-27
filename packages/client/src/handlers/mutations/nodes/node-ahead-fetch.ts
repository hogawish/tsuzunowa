import type { MutationHandler } from '@colanode/client/lib/types';
import type {
  NodeAheadFetchMutationInput,
  NodeAheadFetchMutationOutput,
} from '@colanode/client/mutations/nodes/node-ahead-fetch';
import type { AppService } from '@colanode/client/services/app-service';

export class NodeAheadFetchMutationHandler implements MutationHandler<NodeAheadFetchMutationInput> {
  constructor(private readonly app: AppService) {}

  async handleMutation(
    input: NodeAheadFetchMutationInput
  ): Promise<NodeAheadFetchMutationOutput> {
    const workspace = this.app.getWorkspace(input.userId);
    if (!workspace) return { status: 'skipped' };
    return workspace.nodeAhead.fetch(input.nodeId);
  }
}
