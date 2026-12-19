import type { QueryHandler } from '@colanode/client/lib/types';
import {
  accountApprovalPage,
  accountApprovalHistory,
  type AccountApprovalsQueryInput,
  type AccountApprovalsQueryOutput,
} from '@colanode/client/queries';
import type { AppService } from '@colanode/client/services/app-service';

export class AccountApprovalsQueryHandler implements QueryHandler<AccountApprovalsQueryInput> {
  constructor(private readonly app: AppService) {}
  async checkForChanges() {
    return { hasChanges: false };
  }
  async handleQuery(
    input: AccountApprovalsQueryInput
  ): Promise<AccountApprovalsQueryOutput> {
    const account = this.app.getAccount(input.accountId);
    if (!account) throw new Error('Sign in first.');
    const base = 'v1/accounts/server-administration/account-approvals';
    const options = {
      retry: 0,
      timeout: 8000,
      searchParams: input.after ? { after: input.after } : undefined,
    };
    if (input.operation === 'history') {
      const raw = await account.client.get(base + '/history', options).json();
      return { operation: 'history', page: accountApprovalHistory.parse(raw) };
    }
    const raw = await account.client.get(base + '/', options).json();
    return { operation: 'pending', page: accountApprovalPage.parse(raw) };
  }
}
