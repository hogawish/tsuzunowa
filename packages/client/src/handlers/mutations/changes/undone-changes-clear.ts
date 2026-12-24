import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import { MutationHandler } from '@colanode/client/lib/types';
import {
  UndoneChangesClearMutationInput,
  UndoneChangesClearMutationOutput,
} from '@colanode/client/mutations/changes/undone-changes-clear';

export class UndoneChangesClearMutationHandler
  extends WorkspaceMutationHandlerBase
  implements MutationHandler<UndoneChangesClearMutationInput>
{
  async handleMutation(
    input: UndoneChangesClearMutationInput
  ): Promise<UndoneChangesClearMutationOutput> {
    await this.getWorkspace(input.userId)
      .database.deleteFrom('undone_changes')
      .where('id', 'in', input.ids)
      .execute();

    return { success: true };
  }
}
