import { HTTPError } from 'ky';
import { z } from 'zod/v4';

import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  type WorkspaceBrowseSaveInput,
} from '@colanode/client/mutations';
import type { AppService } from '@colanode/client/services/app-service';

const savedDocumentSchema = z.object({ revision: z.string().regex(/^\d+$/) });

export class WorkspaceBrowseSaveHandler implements MutationHandler<WorkspaceBrowseSaveInput> {
  constructor(private readonly app: AppService) {}

  async handleMutation(input: WorkspaceBrowseSaveInput) {
    const workspace = this.app.getWorkspace(input.userId);
    if (!workspace?.readOnDemand) {
      throw new MutationError(
        MutationErrorCode.WorkspaceNotFound,
        'The on-demand workspace is unavailable.'
      );
    }
    const id = encodeURIComponent(input.documentId);
    try {
      const result = await workspace.account.client
        .patch(`v1/workspaces/${workspace.workspaceId}/browse/${id}/body`, {
          retry: 0,
          timeout: 10000,
          json: {
            operationId: input.operationId,
            revision: input.revision,
            content: input.content,
          },
        })
        .json();
      return savedDocumentSchema.parse(result);
    } catch (error) {
      if (
        error instanceof HTTPError &&
        [401, 403, 404].includes(error.response.status)
      ) {
        await workspace.browseCache.forget(input.documentId).catch(() => {});
        throw new MutationError(
          MutationErrorCode.NodeNotFound,
          'The server no longer allows editing this document.'
        );
      }
      const apiError = await parseApiError(error);
      const code =
        error instanceof HTTPError && error.response.status === 409
          ? MutationErrorCode.DocumentSaveConflict
          : MutationErrorCode.ApiError;
      throw new MutationError(code, apiError.message);
    }
  }
}
