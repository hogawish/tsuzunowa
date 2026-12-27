import { HTTPError } from 'ky';

import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  type ServerNoticeMutationInput,
} from '@colanode/client/mutations';
import type { AppService } from '@colanode/client/services/app-service';
import { serverNoticeSchema } from '@colanode/core';

export class ServerNoticeMutationHandler implements MutationHandler<ServerNoticeMutationInput> {
  constructor(private readonly app: AppService) {}
  async handleMutation(input: ServerNoticeMutationInput) {
    const account = this.app.getAccount(input.accountId);
    if (!account)
      throw new MutationError(
        MutationErrorCode.AccountNotFound,
        'Sign in first.'
      );
    try {
      const raw = await account.client
        .patch('v1/accounts/server-administration/notice/', {
          json: {
            message: input.message,
            tone: input.tone,
            expectedVersion: input.expectedVersion,
          },
          retry: 0,
          timeout: 8000,
        })
        .json();
      return serverNoticeSchema.parse(raw);
    } catch (error) {
      const apiError = await parseApiError(error);
      throw new MutationError(
        error instanceof HTTPError && error.response.status === 409
          ? MutationErrorCode.ServerNoticeChanged
          : MutationErrorCode.ApiError,
        apiError.message
      );
    } finally {
      // Refresh after a conflict too. A failed refresh must not undo a successful save.
      void account.server.sync().catch(() => {});
    }
  }
}
