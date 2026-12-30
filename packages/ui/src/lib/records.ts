import {
  readFieldCell,
  type FieldAttributes,
  type FieldValue,
} from '@colanode/core';

/**
 * Whether a field has nothing to show for a record. A checkbox always shows
 * something, and so does who made the record and when.
 */
export const isRecordFieldEmpty = (
  record: { fields: Record<string, FieldValue>; updatedBy?: string | null },
  field: FieldAttributes
): boolean => {
  if (readFieldCell(record.fields, field).original !== null) return false;
  const value = record.fields[field.id]?.value;
  switch (field.type) {
    case 'boolean':
    case 'created_at':
    case 'created_by':
    case 'updated_at':
    case 'rollup':
      // The row does not hold a rollup. Its cell shows what there is to show.
      return false;
    case 'updated_by':
      return !record.updatedBy;
    case 'file':
      // Files have no value to show in a view yet.
      return true;
    case 'select':
      return typeof value !== 'string' || !field.options?.[value];
    case 'multi_select':
      return (
        !Array.isArray(value) || !value.some((id) => !!field.options?.[id])
      );
    case 'relation':
      return !field.databaseId || !Array.isArray(value) || value.length === 0;
    case 'collaborator':
      return !Array.isArray(value) || value.length === 0;
    default:
      return value === undefined || value === null || value === '';
  }
};
