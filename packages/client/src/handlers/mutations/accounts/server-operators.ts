import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  type ServerOperatorChangeMutationInput,
  type ServerOperatorOpenedMutationInput,
} from '@colanode/client/mutations';
import type { AppService } from '@colanode/client/services/app-service';

const post = async (
  app: AppService,
  accountId: string,
  action: 'add' | 'remove' | 'opened',
  json: object
) => {
  const account = app.getAccount(accountId);
  if (!account)
    throw new MutationError(
      MutationErrorCode.AccountNotFound,
      'Sign in first.'
    );
  try {
    await account.client.post(
      `v1/accounts/server-administration/operators/${action}`,
      { json, retry: 0, timeout: 15_000 }
    );
    return { success: true };
  } catch (error) {
    const apiError = await parseApiError(error);
    throw new MutationError(MutationErrorCode.ApiError, apiError.message);
  }
};

export class ServerOperatorChangeMutationHandler implements MutationHandler<ServerOperatorChangeMutationInput> {
  constructor(private readonly app: AppService) {}

  handleMutation(input: ServerOperatorChangeMutationInput) {
    const { accountId, action, targetAccountId } = input;
    const { currentPassword, googleCode, providerConfirmation } = input;
    return post(this.app, accountId, action, {
      accountId: targetAccountId,
      currentPassword,
      googleCode,
      providerConfirmation,
    });
  }
}

export class ServerOperatorOpenedMutationHandler implements MutationHandler<ServerOperatorOpenedMutationInput> {
  constructor(private readonly app: AppService) {}

  handleMutation({ accountId }: ServerOperatorOpenedMutationInput) {
    return post(this.app, accountId, 'opened', {});
  }
}
