import { HTTPError } from 'ky';

import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import { parseApiError } from '@colanode/client/lib/ky';
import { readExportWithBackoff } from '@colanode/client/lib/read-export';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  type NodeTrashMutationInput,
  type NodeTrashMutationOutput,
} from '@colanode/client/mutations';
import {
  ApiErrorCode,
  deletedNodeBatchResultSchema,
  deletedNodeListSchema,
  type DeletedNodeResult,
  deletedNodeSchema,
} from '@colanode/core';

// The web app stops waiting for an answer after 30 seconds, and a restore of
// very much takes longer.
const ANSWER_WITHIN = 20_000;

export class NodeTrashMutationHandler
  extends WorkspaceMutationHandlerBase
  implements MutationHandler<NodeTrashMutationInput>
{
  private readonly batches = new Map<string, Promise<DeletedNodeResult[]>>();

  /** Asking again waits for the same batch. */
  private async runBatch(key: string, start: () => Promise<unknown>) {
    let batch = this.batches.get(key);
    if (!batch) {
      // A refusal for too many requests comes before anything is done.
      batch = readExportWithBackoff(start)
        .then((result) => deletedNodeBatchResultSchema.parse(result).results)
        .finally(() => this.batches.delete(key));
      this.batches.set(key, batch);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const later = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ANSWER_WITHIN);
    });
    try {
      return await Promise.race([batch, later]);
    } finally {
      clearTimeout(timer);
    }
  }

  async handleMutation(
    input: NodeTrashMutationInput
  ): Promise<NodeTrashMutationOutput> {
    const workspace = this.getWorkspace(input.userId);
    const post = (json: object, timeout?: number) =>
      workspace.account.client
        .post(
          `v1/workspaces/${workspace.workspaceId}/deleted-nodes/${input.action}`,
          { retry: 0, json, ...(timeout && { timeout }) }
        )
        .json();
    if (input.action === 'undo')
      return {
        action: input.action,
        result: await workspace.nodes.undoDelete(input.nodeId),
      };
    try {
      if (input.action === 'list')
        return {
          action: input.action,
          result: deletedNodeListSchema.parse(
            await post({ search: input.search, cursor: input.cursor })
          ),
        };
      if (!('nodeIds' in input))
        return {
          action: input.action,
          result: deletedNodeSchema.parse(await post({ nodeId: input.nodeId })),
        };
      const { nodeIds } = input;
      return {
        action: input.action,
        result: await this.runBatch(`${input.action} ${nodeIds}`, () =>
          // All that was in one of them comes back in one go.
          post({ nodeIds }, 600_000)
        ),
      };
    } catch (error) {
      const parsed = await parseApiError(error);
      if (input.action === 'read' && parsed.code === ApiErrorCode.Forbidden)
        return { action: input.action, result: null };
      throw new MutationError(
        MutationErrorCode.ApiError,
        input.action === 'restore' && !(error instanceof HTTPError)
          ? 'The server could not be reached. Once you are connected, you can restore it from Trash.'
          : parsed.message
      );
    }
  }
}
