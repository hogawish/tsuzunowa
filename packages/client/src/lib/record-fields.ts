import { mergeFieldValue } from '@colanode/client/lib/merge-edit';
import type { RecordFieldSetMutationInput } from '@colanode/client/mutations/nodes/record-field-set';
import type { RecordFieldsChange } from '@colanode/client/mutations/nodes/record-fields-set';
import {
  clearCell,
  type FieldAttributes,
  type FieldValue,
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

/**
 * Does to one record what was chosen for many. Options are put in or taken out
 * of what this record holds, so that no two records have to hold the same.
 */
export const changeRecordField = (
  attributes: RecordAttributes,
  change: RecordFieldsChange,
  input: {
    databaseId: string;
    field: FieldAttributes;
    /** What this device showed. Null is an empty cell. */
    shown: FieldValue | null;
  }
): RecordAttributes => {
  const { databaseId, field, shown } = input;
  const fieldId = field.id;
  if (change.action === 'set')
    return setRecordField(
      attributes,
      { databaseId, fieldId, before: shown, value: change.value },
      field
    );

  const cell = attributes.fields[fieldId];
  const held = cell?.type === 'string_array' ? cell.value : [];
  const value =
    change.action === 'add'
      ? [...new Set([...held, ...change.optionIds])]
      : held.filter((id) => !change.optionIds.includes(id));
  if (value.length === held.length) return attributes;
  return setRecordField(
    attributes,
    {
      databaseId,
      fieldId,
      before: undefined,
      value: value.length ? { type: 'string_array', value } : null,
    },
    field
  );
};
