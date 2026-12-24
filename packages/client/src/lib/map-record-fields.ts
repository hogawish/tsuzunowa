import type { FieldAttributes, FieldValue } from '@colanode/core';

// Written by the app itself, so there is nothing to carry over.
const computedTypes = new Set([
  'created_at',
  'created_by',
  'updated_at',
  'updated_by',
  'rollup',
]);

const isEmpty = (value: FieldValue) =>
  (typeof value.value === 'string' || Array.isArray(value.value)) &&
  value.value.length === 0;

/**
 * Fits the values of a record to the columns of another database. A column
 * takes a value when it has the same name and type, and an option when it has
 * the same name. Everything else is named in `skipped`, never guessed.
 */
export const mapRecordFields = (
  values: Record<string, FieldValue>,
  sourceFields: Record<string, FieldAttributes>,
  targetFields: Record<string, FieldAttributes>
): { fields: Record<string, FieldValue>; skipped: string[] } => {
  const fields: Record<string, FieldValue> = {};
  const skipped: string[] = [];
  const targets = Object.values(targetFields);

  for (const [id, value] of Object.entries(values)) {
    const source = sourceFields[id];
    if (!source || computedTypes.has(source.type) || isEmpty(value)) continue;
    const target = targets.find(
      (field) =>
        field.type === source.type &&
        field.name.trim() === source.name.trim() &&
        !(field.id in fields)
    );
    if (!target) {
      skipped.push(source.name);
      continue;
    }

    if (
      (source.type === 'select' || source.type === 'multi_select') &&
      target.type === source.type
    ) {
      const chosen = Array.isArray(value.value)
        ? value.value
        : [String(value.value)];
      const options = Object.values(target.options ?? {});
      const matched = chosen.flatMap((optionId) => {
        const name = source.options?.[optionId]?.name;
        const option = options.find((item) => item.name === name);
        return option ? [option.id] : [];
      });
      if (matched.length < chosen.length) skipped.push(source.name);
      if (matched.length === 0) continue;
      fields[target.id] =
        value.type === 'string_array'
          ? { type: 'string_array', value: matched }
          : { type: 'string', value: matched[0]! };
      continue;
    }

    // A relation points into one database, and the ids mean nothing elsewhere.
    if (
      source.type === 'relation' &&
      target.type === 'relation' &&
      source.databaseId !== target.databaseId
    ) {
      skipped.push(source.name);
      continue;
    }
    fields[target.id] = value;
  }

  return { fields, skipped };
};
