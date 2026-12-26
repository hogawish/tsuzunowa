import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  type AccountSuspensionMutationInput,
  type AccountSuspensionMutationOutput,
} from '@colanode/client/mutations';
import type { AppService } from '@colanode/client/services/app-service';

export class AccountSuspensionMutationHandler implements MutationHandler<AccountSuspensionMutationInput> {
  constructor(private readonly app: AppService) {}

  async handleMutation(
    input: AccountSuspensionMutationInput
  ): Promise<AccountSuspensionMutationOutput> {
    const account = this.app.getAccount(input.operatorAccountId);
    if (!account)
      throw new MutationError(
        MutationErrorCode.AccountNotFound,
        'Sign in first.'
      );
    const target = encodeURIComponent(input.targetAccountId);
    try {
      await account.client.post(
        `v1/accounts/server-administration/accounts/${target}/${input.action}`,
        {
          json:
            input.action === 'suspend' && input.confirmOnlyOwner
              ? { confirmOnlyOwner: true }
              : {},
          retry: 0,
          timeout: 30_000,
        }
      );
      return { success: true };
    } catch (error) {
      const apiError = await parseApiError(error);
      throw new MutationError(MutationErrorCode.ApiError, apiError.message);
    }
  }
}
