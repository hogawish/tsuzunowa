import type { MutationHandler } from '@colanode/client/lib/types';
import type {
  DatabaseAheadFetchMutationInput,
  DatabaseAheadFetchMutationOutput,
} from '@colanode/client/mutations/nodes/database-ahead-fetch';
import type { AppService } from '@colanode/client/services/app-service';

export class DatabaseAheadFetchMutationHandler implements MutationHandler<DatabaseAheadFetchMutationInput> {
  constructor(private readonly app: AppService) {}

  async handleMutation(
    input: DatabaseAheadFetchMutationInput
  ): Promise<DatabaseAheadFetchMutationOutput> {
    // Nothing is written on the reader's behalf, so a workspace they may only
    // read is served like any other.
    const workspace = this.app.getWorkspace(input.userId);
    if (!workspace) return { status: 'skipped', rowCount: 0, hasMore: false };
    const { type: _type, userId: _userId, ...request } = input;
    return workspace.databaseAhead.fetch(request);
  }
}
