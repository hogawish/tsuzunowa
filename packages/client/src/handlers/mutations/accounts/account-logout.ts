import { MutationHandler } from '@colanode/client/lib/types';
import { MutationError, MutationErrorCode } from '@colanode/client/mutations';
import {
  AccountLogoutMutationInput,
  AccountLogoutMutationOutput,
} from '@colanode/client/mutations/accounts/account-logout';
import { removeAccountFromDevice } from '@colanode/client/services/accounts/account-removal';
import { AppService } from '@colanode/client/services/app-service';

export class AccountLogoutMutationHandler implements MutationHandler<AccountLogoutMutationInput> {
  private readonly app: AppService;

  constructor(appService: AppService) {
    this.app = appService;
  }

  async handleMutation(
    input: AccountLogoutMutationInput
  ): Promise<AccountLogoutMutationOutput> {
    const removed = await removeAccountFromDevice(
      this.app,
      input.accountId,
      input.requireSignedOut
    );

    if (!removed) {
      throw new MutationError(
        MutationErrorCode.AccountNotFound,
        'Account was not found or has been logged out already. Try closing the app and opening it again.'
      );
    }

    return {
      success: true,
    };
  }
}
