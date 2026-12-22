import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  type ServerAppearanceMutationInput,
} from '@colanode/client/mutations';
import type { AppService } from '@colanode/client/services/app-service';
import { serverAppearanceSchema } from '@colanode/core';

export class ServerAppearanceMutationHandler implements MutationHandler<ServerAppearanceMutationInput> {
  constructor(private readonly app: AppService) {}
  async handleMutation(input: ServerAppearanceMutationInput) {
    const account = this.app.getAccount(input.accountId);
    if (!account)
      throw new MutationError(
        MutationErrorCode.AccountNotFound,
        'Sign in first.'
      );
    try {
      const raw = await account.client
        .patch('v1/accounts/server-administration/appearance/', {
          json: { theme: input.theme, expectedVersion: input.expectedVersion },
          retry: 0,
          timeout: 8000,
        })
        .json();
      return serverAppearanceSchema.parse(raw);
    } catch (error) {
      const apiError = await parseApiError(error);
      throw new MutationError(MutationErrorCode.ApiError, apiError.message);
    } finally {
      // Refresh after a conflict too. A failed refresh must not undo a successful save.
      void account.server.sync().catch(() => {});
    }
  }
}
