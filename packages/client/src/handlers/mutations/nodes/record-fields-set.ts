import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import type { MutationHandler } from '@colanode/client/lib/types';
import type {
  RecordFieldsSetMutationInput,
  RecordFieldsSetMutationOutput,
} from '@colanode/client/mutations/nodes/record-fields-set';

export class RecordFieldsSetMutationHandler
  extends WorkspaceMutationHandlerBase
  implements MutationHandler<RecordFieldsSetMutationInput>
{
  handleMutation(
    input: RecordFieldsSetMutationInput
  ): Promise<RecordFieldsSetMutationOutput> {
    return this.getWorkspace(input.userId).recordBulk.setField(input);
  }
}
