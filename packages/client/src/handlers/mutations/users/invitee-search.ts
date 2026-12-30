import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  type InviteeSearchMutationInput,
  MutationError,
  MutationErrorCode,
} from '@colanode/client/mutations';
import type { InviteeSearchResult } from '@colanode/core';

/** Asks the server each time. Results are not kept on this device. */
export class InviteeSearchMutationHandler
  extends WorkspaceMutationHandlerBase
  implements MutationHandler<InviteeSearchMutationInput>
{
  async handleMutation(
    input: InviteeSearchMutationInput
  ): Promise<InviteeSearchResult> {
    const workspace = this.getWorkspace(input.userId);
    try {
      return await workspace.account.client
        .post(`v1/workspaces/${workspace.workspaceId}/invitee-search`, {
          json: { query: input.query, target: input.target },
          retry: 0,
        })
        .json<InviteeSearchResult>();
    } catch (error) {
      const apiError = await parseApiError(error);
      throw new MutationError(MutationErrorCode.ApiError, apiError.message);
    }
  }
}
