import { parseApiError } from '@colanode/client/lib/ky';
import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  type SpaceAdminBecomeInput,
} from '@colanode/client/mutations';
import type { AppService } from '@colanode/client/services/app-service';

export class SpaceAdminBecomeHandler implements MutationHandler<SpaceAdminBecomeInput> {
  constructor(private readonly app: AppService) {}

  async handleMutation(input: SpaceAdminBecomeInput) {
    const account = this.app.getAccount(input.accountId);
    if (!account)
      throw new MutationError(
        MutationErrorCode.AccountNotFound,
        'Sign in first.'
      );
    try {
      await account.client.post(
        `v1/workspaces/${encodeURIComponent(input.workspaceId)}/space-admins/${encodeURIComponent(input.spaceId)}`,
        { json: { reason: input.reason }, retry: 0 }
      );
    } catch (error) {
      const apiError = await parseApiError(error);
      throw new MutationError(MutationErrorCode.ApiError, apiError.message);
    }
    return { success: true as const };
  }
}
