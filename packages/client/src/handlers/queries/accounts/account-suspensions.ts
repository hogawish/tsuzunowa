import type { QueryHandler } from '@colanode/client/lib/types';
import {
  accountSuspensionPage,
  type AccountSuspensionPage,
  type AccountSuspensionsQueryInput,
} from '@colanode/client/queries';
import type { AppService } from '@colanode/client/services/app-service';

export class AccountSuspensionsQueryHandler implements QueryHandler<AccountSuspensionsQueryInput> {
  constructor(private readonly app: AppService) {}

  async checkForChanges() {
    return { hasChanges: false };
  }

  async handleQuery(
    input: AccountSuspensionsQueryInput
  ): Promise<AccountSuspensionPage> {
    const account = this.app.getAccount(input.accountId);
    if (!account) throw new Error('Sign in first.');
    const raw = await account.client
      .post('v1/accounts/server-administration/accounts/search', {
        json: {
          search: input.search,
          suspended: input.suspended,
          after: input.after,
        },
        retry: 0,
        timeout: 8000,
      })
      .json();
    return accountSuspensionPage.parse(raw);
  }
}
