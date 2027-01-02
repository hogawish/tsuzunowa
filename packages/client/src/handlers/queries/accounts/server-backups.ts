import type { QueryHandler } from '@colanode/client/lib/types';
import type { ServerBackupsQueryInput } from '@colanode/client/queries';
import type { AppService } from '@colanode/client/services/app-service';
import { backupStatusSchema } from '@colanode/core';

export class ServerBackupsQueryHandler implements QueryHandler<ServerBackupsQueryInput> {
  constructor(private readonly app: AppService) {}
  async checkForChanges() {
    return { hasChanges: false };
  }
  async handleQuery({ accountId }: ServerBackupsQueryInput) {
    const account = this.app.getAccount(accountId);
    if (!account) throw new Error('Sign in first.');
    return backupStatusSchema.parse(
      await account.client
        .get('v1/accounts/server-administration/backups', {
          retry: 0,
          timeout: 15_000,
        })
        .json()
    );
  }
}
