import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import { MutationHandler } from '@colanode/client/lib/types';
import {
  KeptValueForgetMutationInput,
  KeptValueForgetMutationOutput,
} from '@colanode/client/mutations/changes/kept-value-forget';

export class KeptValueForgetMutationHandler
  extends WorkspaceMutationHandlerBase
  implements MutationHandler<KeptValueForgetMutationInput>
{
  async handleMutation(
    input: KeptValueForgetMutationInput
  ): Promise<KeptValueForgetMutationOutput> {
    await this.getWorkspace(input.userId).keptValues.forget(input);
    return { success: true };
  }
}
