import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  accountVerificationChangeSchema,
  type AccountVerificationMutationInput,
  type AccountVerificationMutationOutput,
} from '@colanode/client/mutations';
import type { AppService } from '@colanode/client/services/app-service';

export class AccountVerificationMutationHandler implements MutationHandler<AccountVerificationMutationInput> {
  constructor(private readonly app: AppService) {}
  async handleMutation(
    input: AccountVerificationMutationInput
  ): Promise<AccountVerificationMutationOutput> {
    const account = this.app.getAccount(input.accountId);
    if (!account)
      throw new MutationError(
        MutationErrorCode.AccountNotFound,
        'Sign in first.'
      );
    try {
      const raw = await account.client
        .patch('v1/accounts/server-administration/account-verification/', {
          json: { mode: input.mode, expectedVersion: input.expectedVersion },
          retry: 0,
          timeout: 8000,
        })
        .json();
      return accountVerificationChangeSchema.parse(raw);
    } catch (error) {
      const apiError = await parseApiError(error);
      throw new MutationError(MutationErrorCode.ApiError, apiError.message);
    }
  }
}
