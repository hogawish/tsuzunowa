import type { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  type WorkspaceBrowseDraftInput,
} from '@colanode/client/mutations';
import type { AppService } from '@colanode/client/services/app-service';
import { canOpenBrowseDraft } from '@colanode/client/services/workspaces/browse-drafts';

export class WorkspaceBrowseDraftHandler implements MutationHandler<WorkspaceBrowseDraftInput> {
  constructor(private readonly app: AppService) {}

  async handleMutation(input: WorkspaceBrowseDraftInput) {
    const workspace = this.app.getWorkspace(input.userId);
    if (!workspace?.readOnDemand) {
      throw new MutationError(
        MutationErrorCode.WorkspaceNotFound,
        'Local draft storage is unavailable.'
      );
    }
    const { documentId, draftId } = input;
    const drafts = workspace.browseDrafts;
    switch (input.action) {
      case 'write':
        if (!(await drafts.write(documentId, draftId, input.draft))) {
          throw new MutationError(
            MutationErrorCode.StorageLimitExceeded,
            'Local draft storage is full.'
          );
        }
        return {};
      case 'discard':
        await drafts.discard(documentId, draftId);
        return {};
      case 'restore': {
        if (!(await canOpenBrowseDraft(workspace, documentId))) {
          throw new MutationError(
            MutationErrorCode.NodeNotFound,
            'Editing access is unavailable.'
          );
        }
        const restored = await drafts.take(documentId, draftId, input.nextId);
        if (!restored) {
          throw new MutationError(
            MutationErrorCode.NodeNotFound,
            'This draft is no longer in the list.'
          );
        }
        return { restored };
      }
    }
  }
}
