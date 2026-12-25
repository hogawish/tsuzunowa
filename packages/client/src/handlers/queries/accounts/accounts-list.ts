import { SelectAccount } from '@colanode/client/databases/app';
import { mapAccount } from '@colanode/client/lib/mappers';
import { ChangeCheckResult, QueryHandler } from '@colanode/client/lib/types';
import { AccountListQueryInput } from '@colanode/client/queries/accounts/account-list';
import { AppService } from '@colanode/client/services/app-service';
import { Account } from '@colanode/client/types/accounts';
import { Event } from '@colanode/client/types/events';

export class AccountListQueryHandler implements QueryHandler<AccountListQueryInput> {
  private readonly app: AppService;

  constructor(app: AppService) {
    this.app = app;
  }

  public async handleQuery(_: AccountListQueryInput): Promise<Account[]> {
    const rows = await this.fetchAccounts();
    const adopted = this.app
      .getAdoptedWorkspaces()
      .map(({ account }) => ({ ...account.account, localAvailable: true }));
    return rows
      .map(
        (row): Account => ({
          ...mapAccount(row),
          localAvailable: this.app.getAccount(row.id) !== null,
        })
      )
      .concat(adopted);
  }

  public async checkForChanges(
    event: Event,
    _: AccountListQueryInput,
    output: Account[]
  ): Promise<ChangeCheckResult<AccountListQueryInput>> {
    if (event.type === 'account.created' || event.type === 'account.updated') {
      const updated = { ...event.account, localAvailable: true };
      const exists = output.some((item) => item.id === updated.id);
      return {
        hasChanges: true,
        result: exists
          ? output.map((item) => (item.id === updated.id ? updated : item))
          : [...output, updated],
      };
    }

    if (event.type === 'account.deleted') {
      const activeAccounts = [...output].filter(
        (account) => account.id !== event.account.id
      );

      return {
        hasChanges: true,
        result: activeAccounts,
      };
    }

    return {
      hasChanges: false,
    };
  }

  private fetchAccounts(): Promise<SelectAccount[]> {
    return this.app.database.selectFrom('accounts').selectAll().execute();
  }
}
