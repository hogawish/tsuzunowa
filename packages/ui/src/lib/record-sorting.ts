// Added: order records by select and multi-select columns.
//
// The query engine cannot do this ordering. A select cell stores the option's
// id, and the order the reader expects is the order the options are defined
// in, so ordering needs an id -> rank lookup. TanStack DB's expression
// language has no CASE and `orderBy` takes no custom comparator, so the
// lookup cannot be written as part of the query. These comparators run in
// `useRecordsQuery` instead, over the whole filtered set.
//
// Everything here is pure, so the comparison rules can be tested on their own.
import { LocalRecordNode } from '@colanode/client/types';
import {
  DatabaseViewSortAttributes,
  FieldAttributes,
  FieldValue,
  SelectOptionAttributes,
  SpecialId,
} from '@colanode/core';

export type SortableRecord = Pick<
  LocalRecordNode,
  'id' | 'name' | 'createdAt' | 'createdBy' | 'updatedAt' | 'updatedBy'
> & {
  fields: Record<string, FieldValue | undefined>;
};

type SortDirection = DatabaseViewSortAttributes['direction'];

/**
 * Where empty cells go, independent of the sort direction.
 *
 * `first` is what the query engine does for every column today (TanStack's
 * default `nulls: 'first'`, which keeps nulls at the head in both
 * directions). Columns we did not change keep it, so their empty cells stay
 * where readers have been seeing them.
 *
 * `last` is what Notion was measured doing for select and multi-select:
 * empty cells are taken out of the comparison and put at the end whichever
 * way the column is sorted. Only those two types use it. Lining the rest of
 * the columns up with Notion is a separate decision, not made here.
 */
type EmptyPlacement = 'first' | 'last';

type RecordComparator = (a: SortableRecord, b: SortableRecord) => number;

export const isOptionSortedFieldType = (
  type: FieldAttributes['type']
): boolean => type === 'select' || type === 'multi_select';

/**
 * True when at least one of the sorts is on a column the query engine cannot
 * order, so the view has to be ordered in JS instead.
 */
export const needsInMemorySorting = (
  sorts: DatabaseViewSortAttributes[],
  fieldsById: Record<string, FieldAttributes>
): boolean =>
  sorts.some((sort) => {
    const field = fieldsById[sort.fieldId];
    return field != null && isOptionSortedFieldType(field.type);
  });

/**
 * Option id -> its place in the order the options are defined in.
 *
 * `index` is a fractional index, so comparing the strings gives the defined
 * order directly. Ids break ties, so the ranks never depend on object key
 * order.
 */
export const buildOptionRanks = (
  options: Record<string, SelectOptionAttributes> | undefined
): Map<string, number> => {
  const ranks = new Map<string, number>();
  if (!options) {
    return ranks;
  }

  Object.values(options)
    .slice()
    .sort((a, b) => {
      if (a.index !== b.index) {
        return a.index < b.index ? -1 : 1;
      }

      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    })
    .forEach((option, rank) => {
      ranks.set(option.id, rank);
    });

  return ranks;
};

/**
 * The one place that decides which option a cell is compared by.
 *
 * A select cell has the one option it holds. A multi-select cell is compared
 * by a single tag — the first one stored on the record — and the rest take no
 * part. That is what Notion was measured doing: rows holding one tag and rows
 * holding several mix freely, so the later tags cannot be entering the
 * comparison.
 *
 * Which tag counts as first when a cell stores its tags in an order other
 * than the order the options are defined in could not be measured, because
 * the data held no such cell. We take the first tag as stored. That is the
 * literal reading of the rule we did measure; picking the lowest-ranked tag
 * instead would add a normalising step Notion is not known to perform.
 * Imported cells store their tags in definition order, so the two readings
 * only part company for a cell retagged inside Tsuzunowa. If that reading
 * turns out to be wrong, this function is the only thing to change.
 *
 * Returns null for a cell with nothing to compare — no value, an empty tag
 * list, or an id whose option has since been deleted and so has no place in
 * the defined order. Those cells are the empty ones, and they go to the end.
 */
export const getOptionSortRank = (
  value: FieldValue | undefined,
  ranks: ReadonlyMap<string, number>
): number | null => {
  if (!value) {
    return null;
  }

  let optionId: string | undefined;
  if (value.type === 'string') {
    optionId = value.value || undefined;
  } else if (value.type === 'string_array') {
    optionId = value.value[0] || undefined;
  }

  if (!optionId) {
    return null;
  }

  return ranks.get(optionId) ?? null;
};

/**
 * Compare two present values the way the query engine does: locale order for
 * strings, element by element for arrays, `<`/`>` for everything else. A view
 * ordered here should keep the order it had when the engine ordered it.
 */
const compareValues = (a: unknown, b: unknown): number => {
  if (typeof a === 'string' && typeof b === 'string') {
    return a.localeCompare(b);
  }

  if (Array.isArray(a) && Array.isArray(b)) {
    const shared = Math.min(a.length, b.length);
    for (let index = 0; index < shared; index++) {
      const result = compareValues(a[index], b[index]);
      if (result !== 0) {
        return result;
      }
    }

    return a.length - b.length;
  }

  const left = a as number;
  const right = b as number;
  if (left < right) {
    return -1;
  }

  if (left > right) {
    return 1;
  }

  return 0;
};

const isEmptyValue = (value: unknown): boolean =>
  value === null || value === undefined;

const makeKeyComparator = (
  getKey: (record: SortableRecord) => unknown,
  direction: SortDirection,
  empties: EmptyPlacement
): RecordComparator => {
  return (a, b) => {
    const left = getKey(a);
    const right = getKey(b);
    const leftEmpty = isEmptyValue(left);
    const rightEmpty = isEmptyValue(right);

    if (leftEmpty && rightEmpty) {
      return 0;
    }

    // Empty cells keep their side of the list whichever way the column is
    // sorted, so where they go is decided before the direction is applied.
    if (leftEmpty) {
      return empties === 'first' ? -1 : 1;
    }

    if (rightEmpty) {
      return empties === 'first' ? 1 : -1;
    }

    const result = compareValues(left, right);
    return direction === 'desc' ? -result : result;
  };
};

const createKeyComparator = (
  sort: DatabaseViewSortAttributes,
  fieldsById: Record<string, FieldAttributes>
): RecordComparator | null => {
  if (sort.fieldId === SpecialId.Name) {
    return makeKeyComparator((record) => record.name, sort.direction, 'first');
  }

  const field = fieldsById[sort.fieldId];
  if (!field) {
    return null;
  }

  if (field.type === 'created_at') {
    return makeKeyComparator(
      (record) => record.createdAt,
      sort.direction,
      'first'
    );
  }

  if (field.type === 'created_by') {
    return makeKeyComparator(
      (record) => record.createdBy,
      sort.direction,
      'first'
    );
  }

  if (field.type === 'updated_at') {
    return makeKeyComparator(
      (record) => record.updatedAt,
      sort.direction,
      'first'
    );
  }

  if (field.type === 'updated_by') {
    return makeKeyComparator(
      (record) => record.updatedBy,
      sort.direction,
      'first'
    );
  }

  if (isOptionSortedFieldType(field.type)) {
    const ranks = buildOptionRanks(
      'options' in field ? field.options : undefined
    );

    return makeKeyComparator(
      (record) => getOptionSortRank(record.fields[field.id], ranks),
      sort.direction,
      'last'
    );
  }

  return makeKeyComparator(
    (record) => record.fields[field.id]?.value,
    sort.direction,
    'first'
  );
};

/**
 * Build the comparator for a view's sorts.
 *
 * Once a view sorts by a select or multi-select column, every one of its
 * sorts is compared here, not in the query: a later key cannot be applied on
 * top of an order the engine already produced. Record id breaks the last tie
 * so the order never wobbles between renders.
 */
export const buildRecordComparator = (
  sorts: DatabaseViewSortAttributes[],
  fieldsById: Record<string, FieldAttributes>
): RecordComparator => {
  const comparators = sorts
    .map((sort) => createKeyComparator(sort, fieldsById))
    .filter((comparator): comparator is RecordComparator => comparator != null);

  return (a, b) => {
    for (const comparator of comparators) {
      const result = comparator(a, b);
      if (result !== 0) {
        return result;
      }
    }

    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };
};
