import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  type ServerStorageMutationInput,
} from '@colanode/client/mutations';
import type { AppService } from '@colanode/client/services/app-service';

const path = 'v1/accounts/server-administration/storage/';

export class ServerStorageMutationHandler implements MutationHandler<ServerStorageMutationInput> {
  constructor(private readonly app: AppService) {}
  async handleMutation(input: ServerStorageMutationInput) {
    const account = this.app.getAccount(input.accountId);
    if (!account)
      throw new MutationError(
        MutationErrorCode.AccountNotFound,
        'Sign in first.'
      );
    try {
      if (input.operation !== 'save')
        await account.client.post(
          `${path}storages/${encodeURIComponent(input.storageId)}/${input.operation}`,
          {
            json:
              input.operation === 'resume'
                ? { originalCannotWrite: input.originalCannotWrite }
                : {},
            retry: 0,
            timeout: 60_000,
          }
        );
      else
        await account.client.patch(path, {
          json: {
            enabled: input.enabled,
            rules: input.rules,
            expectedVersion: input.expectedVersion,
          },
          retry: 0,
          timeout: 15_000,
        });
      return { success: true as const };
    } catch (error) {
      const apiError = await parseApiError(error);
      throw new MutationError(MutationErrorCode.ApiError, apiError.message);
    }
  }
}
