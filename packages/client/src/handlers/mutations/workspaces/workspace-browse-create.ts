import { HTTPError } from 'ky';
import { z } from 'zod/v4';

import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  type WorkspaceBrowseCreateInput,
} from '@colanode/client/mutations';
import type { AppService } from '@colanode/client/services/app-service';

export class WorkspaceBrowseCreateHandler implements MutationHandler<WorkspaceBrowseCreateInput> {
  constructor(private readonly app: AppService) {}

  async handleMutation(input: WorkspaceBrowseCreateInput) {
    const workspace = this.app.getWorkspace(input.userId);
    if (!workspace?.readOnDemand) {
      throw new MutationError(
        MutationErrorCode.WorkspaceNotFound,
        'The on-demand workspace is unavailable.'
      );
    }
    const path = `v1/workspaces/${workspace.workspaceId}/browse/${encodeURIComponent(input.parentId)}/children`;
    try {
      const result = await workspace.account.client
        .post(path, {
          retry: 0,
          timeout: 10000,
          json: { nodeId: input.nodeId, kind: input.kind, name: input.name },
        })
        .json();
      return z.object({ nodeId: z.literal(input.nodeId) }).parse(result);
    } catch (error) {
      if (
        error instanceof HTTPError &&
        [401, 403, 404].includes(error.response.status)
      ) {
        throw new MutationError(
          MutationErrorCode.NodeNotFound,
          'This location is unavailable for creation.'
        );
      }
      const apiError = await parseApiError(error);
      const code =
        error instanceof HTTPError && error.response.status === 409
          ? MutationErrorCode.NodeCreateConflict
          : MutationErrorCode.ApiError;
      throw new MutationError(code, apiError.message);
    }
  }
}
