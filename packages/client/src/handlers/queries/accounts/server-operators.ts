import type { QueryHandler } from '@colanode/client/lib/types';
import type { ServerOperatorsQueryInput } from '@colanode/client/queries';
import type { AppService } from '@colanode/client/services/app-service';
import { type ServerOperators, serverOperatorsSchema } from '@colanode/core';

export class ServerOperatorsQueryHandler implements QueryHandler<ServerOperatorsQueryInput> {
  constructor(private readonly app: AppService) {}

  async checkForChanges() {
    return { hasChanges: false };
  }

  async handleQuery(
    input: ServerOperatorsQueryInput
  ): Promise<ServerOperators> {
    const account = this.app.getAccount(input.accountId);
    if (!account) throw new Error('Sign in first.');
    const raw = await account.client
      .get('v1/accounts/server-administration/operators', {
        retry: 0,
        timeout: 8000,
      })
      .json();
    return serverOperatorsSchema.parse(raw);
  }
}
