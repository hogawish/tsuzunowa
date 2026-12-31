// Modified: preserve unrelated fields and the existing node permission checks.
import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import { mergeFieldValue } from '@colanode/client/lib/merge-edit';
import type { MutationHandler } from '@colanode/client/lib/types';
import type { RecordFieldSetMutationInput } from '@colanode/client/mutations/nodes/record-field-set';
import {
  clearCell,
  type DatabaseAttributes,
  type FieldAttributes,
  fieldValueSchema,
  type RecordAttributes,
} from '@colanode/core';

export const setRecordField = (
  attributes: RecordAttributes,
  input: Pick<
    RecordFieldSetMutationInput,
    'databaseId' | 'fieldId' | 'before' | 'value'
  >,
  field?: FieldAttributes
): RecordAttributes => {
  if (
    attributes.type !== 'record' ||
    attributes.databaseId !== input.databaseId
  ) {
    throw new Error('The record is no longer in this database.');
  }
  const fields = { ...attributes.fields };
  const value =
    input.before === undefined
      ? input.value
      : mergeFieldValue(fields[input.fieldId], input.before, input.value);
  // Somebody else emptied it first. Doing so again would take away what the
  // cell held under an earlier type.
  if (value === null && input.before && !fields[input.fieldId])
    return attributes;
  if (value === null) clearCell(fields, input.fieldId, field);
  else fields[input.fieldId] = fieldValueSchema.parse(value);
  return { ...attributes, fields };
};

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
