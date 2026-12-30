import type { MutationHandler } from '@colanode/client/lib/types';
import type {
  FileAheadFetchMutationInput,
  FileAheadFetchMutationOutput,
} from '@colanode/client/mutations/nodes/file-ahead-fetch';
import type { AppService } from '@colanode/client/services/app-service';

export class FileAheadFetchMutationHandler implements MutationHandler<FileAheadFetchMutationInput> {
  constructor(private readonly app: AppService) {}

  async handleMutation(
    input: FileAheadFetchMutationInput
  ): Promise<FileAheadFetchMutationOutput> {
    const workspace = this.app.getWorkspace(input.userId);
    if (!workspace) return { status: 'skipped' };
    return { status: await workspace.fileAhead.fetch(input.by, input.id) };
  }
}
