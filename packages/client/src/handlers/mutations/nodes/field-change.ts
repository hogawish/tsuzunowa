import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  type FieldChangeMutationInput,
  type FieldChangeMutationOutput,
} from '@colanode/client/mutations';
import {
  fieldChangePreviewSchema,
  fieldChangeStatusSchema,
} from '@colanode/core';

export class FieldChangeMutationHandler
  extends WorkspaceMutationHandlerBase
  implements MutationHandler<FieldChangeMutationInput>
{
  async handleMutation(
    input: FieldChangeMutationInput
  ): Promise<FieldChangeMutationOutput> {
    const workspace = this.getWorkspace(input.userId);
    try {
      const response = await workspace.account.client
        .post(
          `v1/workspaces/${workspace.workspaceId}/field-changes/${input.action}`,
          {
            retry: 0,
            // The preview reads every row of the table.
            timeout: 120_000,
            json:
              'change' in input
                ? input.change
                : { databaseId: input.databaseId },
          }
        )
        .json();
      if (input.action === 'preview')
        return {
          action: input.action,
          preview: fieldChangePreviewSchema.parse(response),
        };
      return {
        action: input.action,
        status: fieldChangeStatusSchema.parse(response),
      };
    } catch (error) {
      const parsed = await parseApiError(error);
      throw new MutationError(MutationErrorCode.ApiError, parsed.message);
    }
  }
}
