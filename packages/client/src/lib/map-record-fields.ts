import {
  readFieldCell,
  type FieldAttributes,
  type FieldValue,
} from '@colanode/core';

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
 * Finds the one item of `targets` that stands for `source`. The same id is the
 * same thing. Otherwise a name decides, and only when a single item has it on
 * either side: with two of them it does not say which is meant.
 */
const findCounterpart = <T extends { id: string }>(
  source: T,
  sources: readonly T[],
  targets: readonly T[],
  sameKind: (a: T, b: T) => boolean,
  sameName: (a: T, b: T) => boolean
): T | undefined => {
  const isSame = (a: T, b: T) => a.id === b.id && sameKind(a, b);
  const isNamesake = (a: T, b: T) => sameKind(a, b) && sameName(a, b);

  const same = targets.find((target) => isSame(source, target));
  if (same) return same;

  const [target, ...others] = targets.filter((item) =>
    isNamesake(source, item)
  );
  if (!target || others.length > 0) return undefined;
  const contested = sources.some(
    (item) =>
      item.id !== source.id &&
      (isNamesake(item, target) || isSame(item, target))
  );
  return contested ? undefined : target;
};

// A relation points into one database, and the ids mean nothing elsewhere.
const takesValuesOf = (a: FieldAttributes, b: FieldAttributes) =>
  a.type === b.type &&
  (a.type !== 'relation' ||
    b.type !== 'relation' ||
    a.databaseId === b.databaseId);

/**
 * Fits the values of a record to the columns of another database. A column
 * takes a value when it is the only one with the same name and type, and an
 * option when it is the only one with the same name. Everything else is named
 * in `skipped`, never guessed.
 */
export const mapRecordFields = (
  values: Record<string, FieldValue>,
  sourceFields: Record<string, FieldAttributes>,
  targetFields: Record<string, FieldAttributes>
): { fields: Record<string, FieldValue>; skipped: string[] } => {
  const fields: Record<string, FieldValue> = {};
  const skipped: string[] = [];
  const sources = Object.values(sourceFields);
  const targets = Object.values(targetFields);

  for (const [id, value] of Object.entries(values)) {
    const source = sourceFields[id];
    if (!source || computedTypes.has(source.type) || isEmpty(value)) continue;
    const target = findCounterpart(
      source,
      sources,
      targets,
      takesValuesOf,
      (a, b) => a.name.trim() === b.name.trim()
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
      const sourceOptions = Object.values(source.options ?? {});
      const targetOptions = Object.values(target.options ?? {});
      const matched = chosen.flatMap((optionId) => {
        const chosenOption = source.options?.[optionId];
        const option =
          chosenOption &&
          findCounterpart(
            chosenOption,
            sourceOptions,
            targetOptions,
            () => true,
            (a, b) => a.name === b.name
          );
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

    fields[target.id] = value;
  }

  // What a column could not convert has no place in another database.
  for (const source of sources)
    if (readFieldCell(values, source).original !== null)
      skipped.push(source.name);

  return { fields, skipped };
};
