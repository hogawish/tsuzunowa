import { parseApiError } from '@colanode/client/lib/ky';
import { MutationHandler } from '@colanode/client/lib/types';
import { MutationError, MutationErrorCode } from '@colanode/client/mutations';
import { AccountPasswordChangeMutationInput } from '@colanode/client/mutations/accounts/account-password-change';
import { AppService } from '@colanode/client/services/app-service';
import { AccountPasswordChangeInput } from '@colanode/core';

export class AccountPasswordChangeMutationHandler implements MutationHandler<AccountPasswordChangeMutationInput> {
  constructor(private readonly app: AppService) {}

  async handleMutation(
    input: AccountPasswordChangeMutationInput
  ): Promise<{ success: true }> {
    const account = this.app.getAccount(input.accountId);
    if (!account) {
      throw new MutationError(
        MutationErrorCode.AccountNotFound,
        'Sign in again to change your password.'
      );
    }

    const body: AccountPasswordChangeInput = {
      currentPassword: input.currentPassword,
      newPassword: input.newPassword,
    };

    try {
      await account.client.patch('v1/accounts/me/password', {
        json: body,
        retry: 0,
      });
    } catch (error) {
      const apiError = await parseApiError(error);
      throw new MutationError(MutationErrorCode.ApiError, apiError.message);
    }

    return { success: true };
  }
}
