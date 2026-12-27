import type { QueryHandler } from '@colanode/client/lib/types';
import type {
  ServerStoragePreviewQueryInput,
  ServerStorageQueryInput,
} from '@colanode/client/queries';
import type { AppService } from '@colanode/client/services/app-service';
import {
  serverStorageOverviewSchema,
  storageRulePreviewSchema,
} from '@colanode/core';

const path = 'v1/accounts/server-administration/storage/';

const getClient = (app: AppService, accountId: string) => {
  const account = app.getAccount(accountId);
  if (!account) throw new Error('Sign in first.');
  return account.client;
};

export class ServerStorageQueryHandler implements QueryHandler<ServerStorageQueryInput> {
  constructor(private readonly app: AppService) {}
  async checkForChanges() {
    return { hasChanges: false };
  }
  async handleQuery({ accountId }: ServerStorageQueryInput) {
    return serverStorageOverviewSchema.parse(
      await getClient(this.app, accountId)
        .get(path, { retry: 0, timeout: 20_000 })
        .json()
    );
  }
}

export class ServerStoragePreviewQueryHandler implements QueryHandler<ServerStoragePreviewQueryInput> {
  constructor(private readonly app: AppService) {}
  async checkForChanges() {
    return { hasChanges: false };
  }
  async handleQuery({ accountId, rules }: ServerStoragePreviewQueryInput) {
    return storageRulePreviewSchema.parse(
      await getClient(this.app, accountId)
        .post(path + 'preview', { json: { rules }, retry: 0, timeout: 30_000 })
        .json()
    );
  }
}
