import { HTTPError } from 'ky';

import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import { readRetryAfter } from '@colanode/client/lib/retry-after';
import type {
  ChangeCheckResult,
  QueryHandler,
} from '@colanode/client/lib/types';
import type {
  NodeStatesGetQueryInput,
  NodeStatesGetQueryOutput,
} from '@colanode/client/queries/nodes/node-states-get';
import type { NodeAttributes, NodeStatesOutput } from '@colanode/core';
import { YDoc } from '@colanode/crdt';

export class NodeStatesGetQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<NodeStatesGetQueryInput>
{
  public async handleQuery(
    input: NodeStatesGetQueryInput
  ): Promise<NodeStatesGetQueryOutput> {
    const workspace = this.getWorkspace(input.userId);
    try {
      const { states } = await workspace.account.client
        .post(`v1/workspaces/${workspace.workspaceId}/node-states`, {
          json: { ids: input.ids },
          retry: 0,
        })
        .json<NodeStatesOutput>();
      return {
        nodes: states.map(({ id, state }) => ({
          id,
          attributes: new YDoc(state).getObject<NodeAttributes>(),
        })),
      };
    } catch (error) {
      if (!(error instanceof HTTPError) || error.response.status !== 429)
        throw error;
      return {
        nodes: null,
        retryAfter: readRetryAfter(error.response.headers),
      };
    }
  }

  public async checkForChanges(): Promise<
    ChangeCheckResult<NodeStatesGetQueryInput>
  > {
    return { hasChanges: false };
  }
}
