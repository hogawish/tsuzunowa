import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import type { MutationHandler } from '@colanode/client/lib/types';
import type { DatabaseOptionsAddMutationInput } from '@colanode/client/mutations/nodes/database-options-add';
import {
  compareString,
  generateFractionalIndex,
  selectOptionAttributesSchema,
  type DatabaseAttributes,
} from '@colanode/core';

/**
 * Adds options to the columns as they are at that moment. Sending the whole
 * database back instead would undo what somebody else changed in it.
 */
export const addDatabaseOptions = (
  attributes: DatabaseAttributes,
  columns: DatabaseOptionsAddMutationInput['columns']
): DatabaseAttributes => {
  if (attributes.type !== 'database')
    throw new Error('The database is not available any more.');
  if (attributes.locked) throw new Error('The database is locked.');
  const fields = { ...attributes.fields };
  for (const column of columns) {
    const field = fields[column.id];
    const options =
      field?.type === 'select' || field?.type === 'multi_select'
        ? { ...field.options }
        : null;
    const names = new Set(
      Object.values(options ?? {}).map((option) => option.name.trim())
    );
    if (
      !field ||
      !options ||
      field.type !== column.type ||
      field.name !== column.name ||
      column.options.some(
        ({ id, name }) => id in options || names.has(name.trim())
      )
    )
      throw new Error('The columns of the database changed.');
    let last = Object.values(options)
      .map((option) => option.index)
      .sort(compareString)
      .at(-1);
    for (const option of column.options) {
      last = generateFractionalIndex(last ?? null, null);
      options[option.id] = selectOptionAttributesSchema.parse({
        ...option,
        index: last,
      });
    }
    fields[column.id] = { ...field, options } as typeof field;
  }
  return { ...attributes, fields };
};

export class DatabaseOptionsAddMutationHandler
  extends WorkspaceMutationHandlerBase
  implements MutationHandler<DatabaseOptionsAddMutationInput>
{
  async handleMutation(input: DatabaseOptionsAddMutationInput) {
    const workspace = this.getWorkspace(input.userId);
    const result = await workspace.nodes.updateNode<DatabaseAttributes>(
      input.databaseId,
      (attributes) => addDatabaseOptions(attributes, input.columns)
    );
    if (result !== 'success')
      throw new Error(`The options could not be added: ${result}`);
    return { success: true };
  }
}
