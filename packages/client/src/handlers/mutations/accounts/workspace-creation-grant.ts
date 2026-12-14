import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  workspaceCreationGrantSchema,
  workspaceCreationTargetSchema,
  type WorkspaceCreationGrantMutationInput,
  type WorkspaceCreationGrantMutationOutput,
} from '@colanode/client/mutations';
import type { AppService } from '@colanode/client/services/app-service';

export class WorkspaceCreationGrantMutationHandler implements MutationHandler<WorkspaceCreationGrantMutationInput> {
  constructor(private readonly app: AppService) {}

  async handleMutation(
    input: WorkspaceCreationGrantMutationInput
  ): Promise<WorkspaceCreationGrantMutationOutput> {
    const account = this.app.getAccount(input.operatorAccountId);
    if (!account) {
      throw new MutationError(
        MutationErrorCode.AccountNotFound,
        'Sign in first.'
      );
    }
    const path = 'v1/accounts/workspace-creation-grants';
    try {
      if (input.action === 'lookup') {
        const target = await account.client
          .post(path + '/lookup', {
            json: { email: input.email },
            retry: 0,
            timeout: 8000,
          })
          .json();
        return {
          action: 'lookup',
          target: workspaceCreationTargetSchema.parse(target),
        };
      }

      const grant = await account.client
        .put(path + '/' + encodeURIComponent(input.accountId), {
          json: { allowed: input.allowed },
          retry: 0,
          timeout: 8000,
        })
        .json();
      return {
        action: 'set',
        grant: workspaceCreationGrantSchema.parse(grant),
      };
    } catch (error) {
      const apiError = await parseApiError(error);
      throw new MutationError(MutationErrorCode.ApiError, apiError.message);
    }
  }
}
