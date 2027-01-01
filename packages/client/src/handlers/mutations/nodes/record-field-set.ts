// Modified: preserve unrelated fields and the existing node permission checks.
import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import { setRecordField } from '@colanode/client/lib/record-fields';
import type { MutationHandler } from '@colanode/client/lib/types';
import type { RecordFieldSetMutationInput } from '@colanode/client/mutations/nodes/record-field-set';
import type { DatabaseAttributes, RecordAttributes } from '@colanode/core';

export class RecordFieldSetMutationHandler
  extends WorkspaceMutationHandlerBase
  implements MutationHandler<RecordFieldSetMutationInput>
{
  async handleMutation(input: RecordFieldSetMutationInput) {
    const workspace = this.getWorkspace(input.userId);
    const parent = await workspace.database
      .selectFrom('nodes')
      .select('attributes')
      .where('id', '=', input.databaseId)
      .executeTakeFirst();
    const field = parent
      ? (JSON.parse(parent.attributes) as DatabaseAttributes).fields?.[
          input.fieldId
        ]
      : undefined;
    const result = await workspace.nodes.updateNode<RecordAttributes>(
      input.recordId,
      (attributes) => setRecordField(attributes, input, field)
    );
    if (result !== 'success')
      throw new Error(`Could not update record: ${result}`);
    return { success: true };
  }
}
