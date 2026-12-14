import { MutationHandler } from '@colanode/client/lib/types';
import {
  BrowsePinMutationInput,
  MutationError,
  MutationErrorCode,
} from '@colanode/client/mutations';
import { AppService } from '@colanode/client/services/app-service';

export class BrowsePinMutationHandler implements MutationHandler<BrowsePinMutationInput> {
  constructor(private readonly app: AppService) {}

  public async handleMutation(input: BrowsePinMutationInput) {
    const workspace = this.app.getWorkspace(input.userId);
    if (!workspace?.readOnDemand) {
      throw new MutationError(
        MutationErrorCode.WorkspaceNotFound,
        'Offline storage is unavailable.'
      );
    }
    if (
      !(await workspace.browseCache.setPinned(
        input.nodeId,
        input.pinned,
        workspace.requiresVerifiedOfflineBody
      ))
    ) {
      throw new MutationError(
        MutationErrorCode.Unknown,
        'The item is unavailable offline or the pin limit has been reached.'
      );
    }
    return { pinned: input.pinned };
  }
}
