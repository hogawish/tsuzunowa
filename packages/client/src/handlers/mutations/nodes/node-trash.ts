import { HTTPError } from 'ky';

import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  type NodeTrashMutationInput,
  type NodeTrashMutationOutput,
} from '@colanode/client/mutations';
import {
  ApiErrorCode,
  deletedNodeListSchema,
  type DeletedNodeRestoreResult,
  deletedNodeRestoreResultSchema,
  deletedNodeSchema,
} from '@colanode/core';

// The web app stops waiting for an answer after 30 seconds, and a restore of
// very much takes longer.
const ANSWER_WITHIN = 20_000;

export class NodeTrashMutationHandler
  extends WorkspaceMutationHandlerBase
  implements MutationHandler<NodeTrashMutationInput>
{
  private readonly restores = new Map<
    string,
    Promise<DeletedNodeRestoreResult>
  >();

  /** Asking again waits for the same restore. */
  private async restore(nodeId: string, start: () => Promise<unknown>) {
    let restore = this.restores.get(nodeId);
    if (!restore) {
      restore = start()
        .then((result) => deletedNodeRestoreResultSchema.parse(result))
        .finally(() => this.restores.delete(nodeId));
      this.restores.set(nodeId, restore);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const later = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ANSWER_WITHIN);
    });
    try {
      return await Promise.race([restore, later]);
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
      const { nodeId } = input;
      if (input.action === 'read')
        return {
          action: input.action,
          result: deletedNodeSchema.parse(await post({ nodeId })),
        };
      if (input.action === 'restore')
        return {
          action: input.action,
          // All of it comes back in one go.
          result: await this.restore(nodeId, () => post({ nodeId }, 600_000)),
        };
      await post({ nodeId });
      return { action: input.action };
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
