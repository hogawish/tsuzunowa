import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  type WorkspaceRequestDecisionMutationInput,
  type WorkspaceRequestMutationInput,
} from '@colanode/client/mutations';
import type { AppService } from '@colanode/client/services/app-service';

const post = async (
  app: AppService,
  accountId: string,
  path: string,
  json?: object
) => {
  const account = app.getAccount(accountId);
  if (!account)
    throw new MutationError(
      MutationErrorCode.AccountNotFound,
      'Sign in first.'
    );
  try {
    await account.client.post(`v1/accounts/${path}`, {
      json,
      retry: 0,
      timeout: 15_000,
    });
    return { success: true };
  } catch (error) {
    const apiError = await parseApiError(error);
    throw new MutationError(MutationErrorCode.ApiError, apiError.message);
  }
};

export class WorkspaceRequestMutationHandler implements MutationHandler<WorkspaceRequestMutationInput> {
  constructor(private readonly app: AppService) {}

  handleMutation(input: WorkspaceRequestMutationInput) {
    const { accountId } = input;
    return input.action === 'ask'
      ? post(this.app, accountId, 'workspace-requests', input.request)
      : post(
          this.app,
          accountId,
          `workspace-requests/${encodeURIComponent(input.requestId)}/withdraw`
        );
  }
}

export class WorkspaceRequestDecisionMutationHandler implements MutationHandler<WorkspaceRequestDecisionMutationInput> {
  constructor(private readonly app: AppService) {}

  handleMutation(input: WorkspaceRequestDecisionMutationInput) {
    const id = encodeURIComponent(input.requestId);
    return post(
      this.app,
      input.accountId,
      `server-administration/workspace-requests/${id}/${input.action}`,
      input.action === 'approve' ? undefined : { reason: input.reason }
    );
  }
}
