import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  accountApprovalResult,
  type AccountApprovalMutationInput,
  type AccountApprovalMutationOutput,
} from '@colanode/client/mutations';
import type { AppService } from '@colanode/client/services/app-service';
export class AccountApprovalMutationHandler implements MutationHandler<AccountApprovalMutationInput> {
  constructor(private readonly app: AppService) {}
  async handleMutation(
    input: AccountApprovalMutationInput
  ): Promise<AccountApprovalMutationOutput> {
    const account = this.app.getAccount(input.operatorAccountId);
    if (!account)
      throw new MutationError(
        MutationErrorCode.AccountNotFound,
        'Sign in first.'
      );
    try {
      const raw = await account.client
        .post(
          'v1/accounts/server-administration/account-approvals/' +
            encodeURIComponent(input.targetAccountId) +
            '/approve',
          { retry: 0, timeout: 8000 }
        )
        .json();
      return accountApprovalResult.parse(raw);
    } catch (error) {
      const apiError = await parseApiError(error);
      throw new MutationError(MutationErrorCode.ApiError, apiError.message);
    }
  }
}
