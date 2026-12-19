import type { QueryHandler } from '@colanode/client/lib/types';
import {
  accountVerificationSettingsSchema,
  type AccountVerificationQueryInput,
  type AccountVerificationQueryOutput,
} from '@colanode/client/queries';
import type { AppService } from '@colanode/client/services/app-service';

export class AccountVerificationQueryHandler implements QueryHandler<AccountVerificationQueryInput> {
  constructor(private readonly app: AppService) {}
  async checkForChanges() {
    return { hasChanges: false };
  }
  async handleQuery(
    input: AccountVerificationQueryInput
  ): Promise<AccountVerificationQueryOutput> {
    const account = this.app.getAccount(input.accountId);
    if (!account) throw new Error('Sign in first.');
    const raw = await account.client
      .get('v1/accounts/server-administration/account-verification/', {
        retry: 0,
        timeout: 8000,
        searchParams: input.before ? { before: input.before } : undefined,
      })
      .json();
    return accountVerificationSettingsSchema.parse(raw);
  }
}
