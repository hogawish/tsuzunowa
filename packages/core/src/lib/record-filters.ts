// Decides in plain code which records a saved view shows. The screen asks its
// query engine the same question (use-records-query.ts), so a change to one
// belongs in the other; record-filter-parity.test.ts compares them.
import { previousFieldIds } from '@colanode/core/lib/field-conversion';
import { notConvertedOperator } from '@colanode/core/lib/field-conversion-views';
import { getShownType } from '@colanode/core/lib/formula-fields';
import { SpecialId } from '@colanode/core/lib/id';
import type { SortableRecord } from '@colanode/core/lib/record-sorting';
import { isStringArray } from '@colanode/core/lib/utils';
import type {
  DatabaseViewFieldFilterAttributes,
  DatabaseViewFilterAttributes,
} from '@colanode/core/registry/nodes/database-view';
import type { FieldAttributes } from '@colanode/core/registry/nodes/field';

/** Null is "unknown", as in SQL: it is not a match, and neither is its opposite. */
type Truth = boolean | null;
type Test = (record: SortableRecord) => Truth;

const not = (value: Truth): Truth => (value === null ? null : !value);
const allOf = (values: Truth[]): Truth =>
  values.includes(false) ? false : values.includes(null) ? null : true;
const anyOf = (values: Truth[]): Truth =>
  values.includes(true) ? true : values.includes(null) ? null : false;

const listTypes = new Set<FieldAttributes['type']>([
  'collaborator',
  'created_by',
  'file',
  'multi_select',
  'relation',
  'select',
  'updated_by',
]);

/** Reads the filters older versions saved, as readFilters does on screen. */
const readFilter = (
  filter: DatabaseViewFieldFilterAttributes,
  type: FieldAttributes['type']
): DatabaseViewFieldFilterAttributes => {
  if (type === 'boolean') return filter;
  const list = listTypes.has(type);
  const known =
    filter.operator === 'equals'
      ? {
          ...filter,
          operator: list
            ? 'is_in'
            : type === 'text'
              ? 'contains'
              : 'is_equal_to',
          value: filter.value || (list ? [] : null),
        }
      : filter;
  return list && !isStringArray(known.value) ? { ...known, value: [] } : known;
};

const compare = (
  operator: string,
  value: unknown,
  expected: string | number
): Truth | undefined => {
  const known = value !== null && value !== undefined;
  const actual = value as string | number;
  switch (operator) {
    case 'is_equal_to':
      return known ? actual === expected : null;
    case 'is_not_equal_to':
      return known ? actual !== expected : null;
    case 'is_after':
    case 'is_greater_than':
      return known ? actual > expected : null;
    case 'is_before':
    case 'is_less_than':
      return known ? actual < expected : null;
    case 'is_on_or_after':
    case 'is_greater_than_or_equal_to':
      return known ? actual >= expected : null;
    case 'is_on_or_before':
    case 'is_less_than_or_equal_to':
      return known ? actual <= expected : null;
    default:
      return undefined;
  }
};

const numberOperators = new Set([
  'is_equal_to',
  'is_not_equal_to',
  'is_greater_than',
  'is_less_than',
  'is_greater_than_or_equal_to',
  'is_less_than_or_equal_to',
]);
const dateOperators = new Set([
  'is_equal_to',
  'is_not_equal_to',
  'is_on_or_after',
  'is_on_or_before',
  'is_after',
  'is_before',
]);

/** `%` and `_` in the typed text are wildcards, because they are on screen. */
const like = (text: string, start: string, end: string) => {
  const body = text
    .toLowerCase()
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/%/g, '.*')
    .replace(/_/g, '.');
  const pattern = new RegExp(`^${start}${body}${end}$`, 's');
  return (value: unknown): Truth =>
    typeof value === 'string' ? pattern.test(value.toLowerCase()) : null;
};

const emptyTest = (
  operator: string,
  read: (record: SortableRecord) => unknown
): Test | null => {
  const missing = (record: SortableRecord) =>
    read(record) === null || read(record) === undefined;
  if (operator === 'is_empty') return missing;
  if (operator === 'is_not_empty') return (record) => !missing(record);
  return null;
};

const textTest = (
  { operator, value }: DatabaseViewFieldFilterAttributes,
  read: (record: SortableRecord) => unknown
): Test | null => {
  const empty = emptyTest(operator, read);
  if (empty) return empty;
  if (typeof value !== 'string' || !value) return null;
  if (operator === 'is_equal_to' || operator === 'is_not_equal_to')
    return (record) => compare(operator, read(record), value) ?? null;
  const on = (start: string, end: string): Test => {
    const test = like(value, start, end);
    return (record) => test(read(record));
  };
  switch (operator) {
    case 'contains':
      return on('.*', '.*');
    case 'does_not_contain': {
      const test = on('.*', '.*');
      return (record) => not(test(record));
    }
    case 'starts_with':
      return on('', '.*');
    case 'ends_with':
      return on('.*', '');
    default:
      return null;
  }
};

const dateTest = (
  { operator, value }: DatabaseViewFieldFilterAttributes,
  read: (record: SortableRecord) => unknown,
  canBeEmpty: boolean
): Test | null => {
  const empty = canBeEmpty ? emptyTest(operator, read) : null;
  if (empty) return empty;
  if (typeof value !== 'string' || !dateOperators.has(operator)) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const day = date.toISOString().split('T')[0]!;
  return (record) => compare(operator, read(record), day) ?? null;
};

const oneOfTest = (
  { operator, value }: DatabaseViewFieldFilterAttributes,
  read: (record: SortableRecord) => unknown,
  userId: string | null
): Test | null => {
  const among =
    (ids: string[]): Test =>
    (record) => {
      const actual = read(record);
      return actual === null || actual === undefined
        ? null
        : ids.includes(actual as string);
    };
  if (userId !== null && operator === 'is_me') return among([userId]);
  if (userId !== null && operator === 'is_not_me') {
    const mine = among([userId]);
    return (record) => not(mine(record));
  }
  if (!isStringArray(value) || !value.length) return null;
  const test = among(value);
  // Any operator but is_in means "none of these" on screen.
  return operator === 'is_in' ? test : (record) => not(test(record));
};

const listTest = (
  { operator, value }: DatabaseViewFieldFilterAttributes,
  read: (record: SortableRecord) => unknown,
  userId: string | null
): Test | null => {
  // An empty list and no list at all are the same here, so nothing is unknown.
  const held = (record: SortableRecord) => {
    const list = read(record);
    return Array.isArray(list) ? (list as string[]) : [];
  };
  const has =
    (ids: string[]): Test =>
    (record) =>
      held(record).some((id) => ids.includes(id));
  if (operator === 'is_empty') return (record) => held(record).length === 0;
  if (operator === 'is_not_empty') return (record) => held(record).length > 0;
  if (userId !== null && operator === 'is_me') return has([userId]);
  if (userId !== null && operator === 'is_not_me')
    return (record) => !has([userId])(record);
  if (!isStringArray(value) || !value.length) return null;
  if (operator === 'is_in') return has(value);
  if (operator === 'is_not_in') return (record) => !has(value)(record);
  return null;
};

/** Null when the filter says nothing yet, which leaves every row in. */
const fieldTest = (
  saved: DatabaseViewFieldFilterAttributes,
  fields: Record<string, FieldAttributes>,
  userId: string
): Test | null => {
  if (saved.fieldId === SpecialId.Name)
    return textTest(saved, (record) => record.name);
  const field = fields[saved.fieldId];
  if (!field) return null;
  // A rollup or formula is compared as what it shows.
  const type = getShownType(field);
  const filter = readFilter(saved, type);
  const read = (record: SortableRecord) => record.fields[field.id]?.value;
  const { operator, value } = filter;
  if (operator === notConvertedOperator) {
    const earlier = previousFieldIds(field);
    if (!earlier.length) return null;
    const isBlank = (value: unknown) =>
      value === undefined ||
      value === null ||
      value === '' ||
      (Array.isArray(value) && !value.length);
    return (record) =>
      (read(record) ?? null) === null &&
      earlier.some((id) => !isBlank(record.fields[id]?.value));
  }

  switch (type) {
    case 'boolean':
      if (operator === 'is_true')
        return (record) => {
          const checked = read(record);
          return checked === null || checked === undefined
            ? null
            : checked === true;
        };
      if (operator === 'is_false')
        return (record) => (read(record) ?? false) === false;
      return null;
    case 'text':
    case 'url':
    case 'email':
    case 'phone':
      return textTest(filter, read);
    case 'number': {
      const empty = emptyTest(operator, read);
      if (empty) return empty;
      if (
        typeof value !== 'number' ||
        Number.isNaN(value) ||
        !numberOperators.has(operator)
      )
        return null;
      return (record) => compare(operator, read(record), value) ?? null;
    }
    case 'date':
      return dateTest(filter, read, true);
    case 'created_at':
      return dateTest(filter, (record) => record.createdAt, false);
    case 'updated_at':
      return dateTest(filter, (record) => record.updatedAt, true);
    case 'created_by':
      return oneOfTest(filter, (record) => record.createdBy, userId);
    case 'updated_by':
      return (
        emptyTest(operator, (record) => record.updatedBy) ??
        oneOfTest(filter, (record) => record.updatedBy, userId)
      );
    case 'select':
      return emptyTest(operator, read) ?? oneOfTest(filter, read, null);
    case 'multi_select':
    case 'relation':
      return listTest(filter, read, null);
    case 'collaborator':
      return listTest(filter, read, userId);
    default:
      return null;
  }
};

/** Whether a record is one of those the filters leave in, for this person. */
export const buildRecordFilter = (
  filters: DatabaseViewFilterAttributes[],
  fields: Record<string, FieldAttributes>,
  userId: string
): ((record: SortableRecord) => boolean) => {
  const tests = filters.flatMap((filter): Test[] => {
    if (filter.type === 'field') {
      const test = fieldTest(filter, fields, userId);
      return test ? [test] : [];
    }
    const nested = filter.filters
      .map((child) => fieldTest(child, fields, userId))
      .filter((test): test is Test => test !== null);
    // Leaving out one branch of an "or" would hide rows the view shows.
    if (
      !nested.length ||
      (filter.operator === 'or' && nested.length < filter.filters.length)
    )
      return [];
    const join = filter.operator === 'or' ? anyOf : allOf;
    return [(record) => join(nested.map((test) => test(record)))];
  });
  return (record) => tests.every((test) => test(record) === true);
};
