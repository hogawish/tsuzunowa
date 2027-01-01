// Modified: sort built-in update fields by record metadata.
import {
  Ref,
  Query,
  and,
  coalesce,
  eq,
  gt,
  gte,
  ilike,
  inArray,
  isNull,
  isUndefined,
  length,
  lt,
  lte,
  not,
  or,
  useLiveQuery,
} from '@tanstack/react-db';
import { useMemo, useRef, useState } from 'react';

import { buildRecordComparator, hasOptionSort } from '@colanode/client/lib';
import type { RankedRecordsQueryInput } from '@colanode/client/queries';
import { LocalRecordNode } from '@colanode/client/types';
import {
  DatabaseViewFieldFilterAttributes,
  DatabaseViewFilterAttributes,
  DatabaseViewSortAttributes,
  FieldAttributes,
  getShownType,
  SpecialId,
  isConvertibleField,
  isStringArray,
  notConvertedOperator,
} from '@colanode/core';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useCurrentRows } from '@colanode/ui/hooks/use-current-rows';
import { useRankedRecords } from '@colanode/ui/hooks/use-ranked-records';
import { useRowsPerPage } from '@colanode/ui/hooks/use-rows-per-page';
import { findRollups, getRollupDatabaseIds } from '@colanode/ui/lib/rollups';

type BooleanExpression = ReturnType<typeof eq>;
type RecordRef = Ref<LocalRecordNode>;

type OrderByDefinition = {
  direction: DatabaseViewSortAttributes['direction'];
  selector: (record: RecordRef) => unknown;
};

type FieldValuePrimitive =
  | string
  | number
  | boolean
  | string[]
  | null
  | undefined;

type ExpressionValue<T> =
  | T
  | Ref<T>
  | Ref<T | null>
  | Ref<T | undefined>
  | null
  | undefined;

type StringValueExpression = Parameters<typeof ilike>[0];
type NumberValueExpression = ExpressionValue<number>;
type BooleanValueExpression = ExpressionValue<boolean>;
type ArrayValueExpression = ExpressionValue<string[]>;

const EMPTY_ROWS: LocalRecordNode[] = [];

const DEFAULT_ORDERING: OrderByDefinition = {
  direction: 'asc',
  selector: (record) => record.id,
};

export const useRecordsQuery = (
  filters: DatabaseViewFilterAttributes[],
  sorts: DatabaseViewSortAttributes[],
  count?: number,
  ids?: { mode: 'include' | 'exclude'; values: readonly string[] },
  manualOrder?: readonly string[],
  // A caller that knows the answer in advance can keep the read from being
  // issued at all. The hooks still run, so this is not a conditional hook;
  // only the query is skipped, and the result reports itself settled and empty.
  enabled: boolean = true
) => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const { recordIds, keyword } = useDatabaseView();

  const rowsPerPage = useRowsPerPage();
  const pageSize = count ?? rowsPerPage;
  const fieldsById = useMemo(
    () => buildFieldsById(database.fields ?? []),
    [database.fields]
  );

  const hasFilterDefinitions = useMemo(
    () => hasUsableFilters(filters, fieldsById),
    [filters, fieldsById]
  );

  // Build a new sorted prefix on each expansion. The collection's dynamic
  // setWindow can keep a cursor from a partially synchronized snapshot and
  // miss newly arriving rows before that cursor.
  const queryKey = JSON.stringify([
    workspace.userId,
    database.id,
    database.fields,
    database.shared,
    pageSize,
    filters,
    sorts,
    ids?.mode,
    ids?.values,
    recordIds,
    keyword,
    manualOrder,
  ]);
  const [page, setPage] = useState({ key: queryKey, count: 1 });
  const pageCount = page.key === queryKey ? page.count : 1;
  const shown = pageCount * pageSize;
  const previous = useRef<{
    key: string;
    rows: LocalRecordNode[];
    hasNext: boolean;
  } | null>(null);
  const ranked = hasOptionSort(sorts, fieldsById);
  // The rows in memory do not hold rollups, and only a few of the rows are in
  // memory. The local database works them out for every row.
  const rollups = findRollups(database.fields, filters, sorts);
  const workerRanked =
    enabled && (ranked || !!keyword || rollups.length > 0) && !database.shared;
  const rankedInput = useMemo((): RankedRecordsQueryInput | undefined => {
    if (!workerRanked) return undefined;
    return {
      type: 'record.ranked.list',
      userId: workspace.userId,
      databaseId: database.id,
      predicate: buildRecordsPredicate(
        workspace,
        filters,
        fieldsById,
        recordIds,
        ids
      ),
      sorts,
      fields: database.fields ?? [],
      limit: shown + 1,
      ...(keyword ? { keyword, manualOrder } : {}),
    };
  }, [queryKey, shown, workerRanked]);
  // These rows do not come out of the collection, but editing one goes
  // through it. A shared database has a collection of its own without this.
  const rankedResult = useRankedRecords(
    rankedInput,
    queryKey + ':' + shown,
    (rows) => workspace.collections.nodes.utils.hold?.(rows),
    getRollupDatabaseIds(rollups, database.fields)
  );
  const liveResult = useLiveQuery(
    (q) => {
      if (!enabled || workerRanked) return undefined;
      let query = q
        .from({ nodes: workspace.collections.nodes })
        .where(({ nodes }) => eq(nodes.type, 'record'))
        .where(({ nodes }) =>
          eq((nodes as unknown as LocalRecordNode).databaseId, database.id)
        );

      if (hasFilterDefinitions) {
        query = query.where(({ nodes }) => {
          return (
            buildFiltersExpression(
              filters,
              fieldsById,
              workspace.userId,
              nodes as unknown as RecordRef
            ) ?? eq(1, 1)
          );
        });
      }

      if (recordIds) {
        query = recordIds.length
          ? query.where(({ nodes }) => inArray(nodes.id, [...recordIds]))
          : query.where(({ nodes }) => eq(nodes.id, ''));
      }

      if (ids?.mode === 'include') {
        query = ids.values.length
          ? query.where(({ nodes }) => inArray(nodes.id, [...ids.values]))
          : query.where(({ nodes }) => eq(nodes.id, ''));
      } else if (ids?.values.length) {
        query = query.where(({ nodes }) =>
          not(inArray(nodes.id, [...ids.values]))
        );
      }

      // Shared databases already have their authorized rows in a local-only
      // collection from the page-share API. Never query the workspace store
      // for a guest who cannot read the database there.
      if (ranked || keyword) return query.orderBy(({ nodes }) => nodes.id);
      const orderings = buildSortDefinitions(sorts, fieldsById);
      const effectiveOrderings =
        orderings.length > 0 ? orderings : [DEFAULT_ORDERING];

      // Equal field values must not move across requested prefixes.
      if (orderings.length > 0) effectiveOrderings.push(DEFAULT_ORDERING);
      effectiveOrderings.forEach(({ selector, direction }) => {
        query = query.orderBy(
          ({ nodes }) => selector(nodes as unknown as RecordRef),
          direction
        );
      });

      return query.limit(shown + 1);
    },
    [queryKey, shown, ranked, enabled]
  );

  const result = workerRanked ? rankedResult : liveResult;
  const resultRows = useMemo(() => {
    let rows = (result.data ?? []).map((node) => node as LocalRecordNode);
    if (keyword && database.shared)
      rows = rows.filter(matchesRecordName(keyword));
    if ((ranked || keyword) && database.shared)
      rows.sort(buildRecordComparator(sorts, fieldsById, manualOrder));
    return rows;
  }, [result.data, queryKey, ranked]);
  const readyRows = useMemo(
    () => resultRows.slice(0, shown),
    [resultRows, shown]
  );
  const hasNext = resultRows.length > shown;
  if (result.isReady) {
    previous.current = { key: queryKey, rows: readyRows, hasNext };
  }
  const lastReady =
    previous.current?.key === queryKey ? previous.current : null;
  const waitingForExpansion =
    pageCount > 1 && !result.isReady && !result.isError;
  const kept = waitingForExpansion ? lastReady : null;
  const rows = kept ? kept.rows : readyRows;
  // The live query follows the collection by itself. Rows read from the local
  // database, and rows kept while more are read, do not.
  const isRead = enabled && (workerRanked || !!kept);
  const currentRows = useCurrentRows(
    workspace.collections.nodes,
    isRead ? rows : EMPTY_ROWS
  );
  if (!enabled) {
    previous.current = null;
    return {
      ...result,
      data: EMPTY_ROWS,
      hasNextPage: false,
      isLoading: false,
      isFetchingNextPage: false,
      isReady: true,
      isError: false,
      fetchNextPage: () => {},
    };
  }
  return {
    ...result,
    data: isRead ? currentRows : rows,
    hasNextPage: kept ? kept.hasNext : hasNext,
    isFetchingNextPage: waitingForExpansion,
    fetchNextPage: () => {
      if (!result.isReady || !hasNext) return;
      setPage((current) => ({
        key: queryKey,
        count: Math.max(
          current.key === queryKey ? current.count : 1,
          pageCount + 1
        ),
      }));
    },
  };
};

/**
 * What the local database needs to pick the same rows as the live query of a
 * view. Capturing the callback of the public query builder requires no query
 * subscription.
 */
export const buildRecordsPredicate = (
  workspace: Pick<ReturnType<typeof useWorkspace>, 'collections' | 'userId'>,
  filters: DatabaseViewFilterAttributes[],
  fieldsById: Record<string, FieldAttributes>,
  recordIds?: readonly string[],
  ids?: { mode: 'include' | 'exclude'; values: readonly string[] }
): BooleanExpression => {
  let predicate: BooleanExpression = eq(1, 1);
  new Query()
    .from({ nodes: workspace.collections.nodes })
    .where(({ nodes }) => {
      const conditions: BooleanExpression[] = [];
      const filter = buildFiltersExpression(
        filters,
        fieldsById,
        workspace.userId,
        nodes as unknown as RecordRef
      );
      if (filter) conditions.push(filter);
      if (recordIds)
        conditions.push(
          recordIds.length
            ? inArray(nodes.id, [...recordIds])
            : eq(nodes.id, '')
        );
      if (ids?.mode === 'include')
        conditions.push(
          ids.values.length
            ? inArray(nodes.id, [...ids.values])
            : eq(nodes.id, '')
        );
      else if (ids?.values.length)
        conditions.push(not(inArray(nodes.id, [...ids.values])));
      predicate = combineWithAnd(conditions) ?? eq(1, 1);
      return predicate;
    });
  return predicate;
};

export const buildFieldsById = (fields: FieldAttributes[]) => {
  return fields.reduce<Record<string, FieldAttributes>>((acc, field) => {
    acc[field.id] = field;
    return acc;
  }, {});
};

const hasUsableFilters = (
  filters: DatabaseViewFilterAttributes[],
  fieldsById: Record<string, FieldAttributes>
): boolean => {
  return filters.some((filter) => {
    if (filter.type === 'group') {
      return filter.filters.some((nested) =>
        hasFieldReference(nested.fieldId, fieldsById)
      );
    }

    return hasFieldReference(filter.fieldId, fieldsById);
  });
};

const hasFieldReference = (
  fieldId: string,
  fieldsById: Record<string, FieldAttributes>
) => {
  if (fieldId === SpecialId.Name) {
    return true;
  }

  return fieldsById[fieldId] != null;
};

const buildSortDefinitions = (
  sorts: DatabaseViewSortAttributes[],
  fieldsById: Record<string, FieldAttributes>
): OrderByDefinition[] => {
  return sorts
    .map((sort) => createSortDefinition(sort, fieldsById))
    .filter((sort): sort is OrderByDefinition => sort != null);
};

const createSortDefinition = (
  sort: DatabaseViewSortAttributes,
  fieldsById: Record<string, FieldAttributes>
): OrderByDefinition | null => {
  if (sort.fieldId === SpecialId.Name) {
    return {
      direction: sort.direction,
      selector: (record) => record.name,
    };
  }

  const field = fieldsById[sort.fieldId];
  if (!field) {
    return null;
  }

  if (field.type === 'created_at') {
    return {
      direction: sort.direction,
      selector: (record) => record.createdAt,
    };
  }

  if (field.type === 'created_by') {
    return {
      direction: sort.direction,
      selector: (record) => record.createdBy,
    };
  }

  if (field.type === 'updated_at') {
    return {
      direction: sort.direction,
      selector: (record) => record.updatedAt,
    };
  }
  if (field.type === 'updated_by') {
    return {
      direction: sort.direction,
      selector: (record) => record.updatedBy,
    };
  }

  return {
    direction: sort.direction,
    selector: (record) => record.fields[field.id]?.value,
  };
};

export const buildFiltersExpression = (
  filters: DatabaseViewFilterAttributes[],
  fieldsById: Record<string, FieldAttributes>,
  currentUserId: string,
  record: RecordRef
): BooleanExpression | null => {
  const expressions = filters
    .map((filter) =>
      filter.type === 'group'
        ? buildFilterGroupExpression(filter, fieldsById, currentUserId, record)
        : buildFieldFilterExpression(filter, fieldsById, currentUserId, record)
    )
    .filter(
      (expression): expression is BooleanExpression => expression != null
    );

  return combineWithAnd(expressions);
};

const buildFilterGroupExpression = (
  filter: Extract<DatabaseViewFilterAttributes, { type: 'group' }>,
  fieldsById: Record<string, FieldAttributes>,
  currentUserId: string,
  record: RecordRef
) => {
  const expressions = filter.filters
    .map((nestedFilter) =>
      buildFieldFilterExpression(
        nestedFilter,
        fieldsById,
        currentUserId,
        record
      )
    )
    .filter(
      (expression): expression is BooleanExpression => expression != null
    );

  if (filter.operator === 'or' && expressions.length < filter.filters.length) {
    return null;
  }

  return filter.operator === 'or'
    ? combineWithOr(expressions)
    : combineWithAnd(expressions);
};

const buildFieldFilterExpression = (
  filter: DatabaseViewFieldFilterAttributes,
  fieldsById: Record<string, FieldAttributes>,
  currentUserId: string,
  record: RecordRef
): BooleanExpression | null => {
  if (filter.fieldId === SpecialId.Name) {
    return buildStringFilterExpression(filter, record.name);
  }

  const field = fieldsById[filter.fieldId];
  if (!field) {
    return null;
  }

  if (filter.operator === notConvertedOperator)
    return buildNotConvertedExpression(record, field);

  switch (getShownType(field)) {
    case 'boolean':
      return buildBooleanFilterExpression(filter, record, field.id);
    case 'collaborator':
      return buildCollaboratorFilterExpression(
        filter,
        record,
        field.id,
        currentUserId
      );
    case 'created_at':
      return buildDateComparisonExpression(filter, record.createdAt, false);
    case 'created_by':
      return buildCreatedByFilterExpression(filter, record, currentUserId);
    case 'date':
      return buildDateComparisonExpression(
        filter,
        getFieldValue<StringValueExpression>(record, field.id),
        true
      );
    case 'email':
      return buildStringFilterExpression(
        filter,
        getFieldValue<StringValueExpression>(record, field.id)
      );
    case 'file':
      return null;
    case 'multi_select':
      return buildArrayFieldFilterExpression(filter, record, field.id);
    case 'number':
      return buildNumberFilterExpression(filter, record, field.id);
    case 'phone':
      return buildStringFilterExpression(
        filter,
        getFieldValue<StringValueExpression>(record, field.id)
      );
    case 'relation':
      return buildArrayFieldFilterExpression(filter, record, field.id);
    case 'select':
      return buildSelectFilterExpression(filter, record, field.id);
    case 'text':
      return buildStringFilterExpression(
        filter,
        getFieldValue<StringValueExpression>(record, field.id)
      );
    case 'url':
      return buildStringFilterExpression(
        filter,
        getFieldValue<StringValueExpression>(record, field.id)
      );
    case 'updated_at':
      return buildDateComparisonExpression(filter, record.updatedAt, true);
    case 'updated_by':
      return buildUpdatedByFilterExpression(filter, record, currentUserId);
    default:
      return null;
  }
};

/** Rows with a value from before the column's type was changed, and no other. */
const buildNotConvertedExpression = (
  record: RecordRef,
  field: FieldAttributes
) => {
  const earlier = isConvertibleField(field) ? (field.previous ?? []) : [];
  const held = combineWithOr(
    earlier.map(({ id, type }) => {
      if (type === 'multi_select')
        return buildArrayIsNotEmpty(
          getFieldValue<ArrayValueExpression>(record, id)
        );
      const value = getFieldValue(record, id);
      return type === 'number' || type === 'boolean'
        ? isValuePresent(value)
        : and(isValuePresent(value), not(eq(value as string, '')));
    })
  );
  return held && and(isValueMissing(getFieldValue(record, field.id)), held);
};

const buildBooleanFilterExpression = (
  filter: DatabaseViewFieldFilterAttributes,
  record: RecordRef,
  fieldId: string
) => {
  const fieldValue = getFieldValue<BooleanValueExpression>(record, fieldId);
  if (filter.operator === 'is_true') {
    return eq(fieldValue, true);
  }

  if (filter.operator === 'is_false') {
    return or(eq(fieldValue, false), isValueMissing(fieldValue));
  }

  return null;
};

const buildCollaboratorFilterExpression = (
  filter: DatabaseViewFieldFilterAttributes,
  record: RecordRef,
  fieldId: string,
  currentUserId: string
) => {
  const fieldValue = getFieldValue<ArrayValueExpression>(record, fieldId);
  if (filter.operator === 'is_empty') {
    return buildArrayIsEmpty(fieldValue);
  }

  if (filter.operator === 'is_not_empty') {
    return buildArrayIsNotEmpty(fieldValue);
  }

  if (filter.operator === 'is_me') {
    return buildArrayContains(fieldValue, [currentUserId]);
  }

  if (filter.operator === 'is_not_me') {
    return buildArrayDoesNotContain(fieldValue, [currentUserId]);
  }

  if (!isStringArray(filter.value) || filter.value.length === 0) {
    return null;
  }

  if (filter.operator === 'is_in') {
    return buildArrayContains(fieldValue, filter.value);
  }

  if (filter.operator === 'is_not_in') {
    return buildArrayDoesNotContain(fieldValue, filter.value);
  }

  return null;
};

const buildCreatedByFilterExpression = (
  filter: DatabaseViewFieldFilterAttributes,
  record: RecordRef,
  currentUserId: string
) => {
  if (filter.operator === 'is_me') {
    return eq(record.createdBy, currentUserId);
  }

  if (filter.operator === 'is_not_me') {
    return not(eq(record.createdBy, currentUserId));
  }

  if (!isStringArray(filter.value) || filter.value.length === 0) {
    return null;
  }

  const comparisons = filter.value.map((value) => eq(record.createdBy, value));
  const combined = combineWithOr(comparisons);

  if (!combined) {
    return null;
  }

  return filter.operator === 'is_in' ? combined : not(combined);
};

const buildUpdatedByFilterExpression = (
  filter: DatabaseViewFieldFilterAttributes,
  record: RecordRef,
  currentUserId: string
) => {
  if (filter.operator === 'is_empty') {
    return isValueMissing(record.updatedBy);
  }

  if (filter.operator === 'is_not_empty') {
    return isValuePresent(record.updatedBy);
  }

  if (filter.operator === 'is_me') {
    return eq(record.updatedBy, currentUserId);
  }

  if (filter.operator === 'is_not_me') {
    return not(eq(record.updatedBy, currentUserId));
  }

  if (!isStringArray(filter.value) || filter.value.length === 0) {
    return null;
  }

  const comparisons = filter.value.map((value) => eq(record.updatedBy, value));
  const combined = combineWithOr(comparisons);

  if (!combined) {
    return null;
  }

  return filter.operator === 'is_in' ? combined : not(combined);
};

const buildDateComparisonExpression = (
  filter: DatabaseViewFieldFilterAttributes,
  valueRef: StringValueExpression,
  includeEmptyChecks: boolean
): BooleanExpression | null => {
  if (includeEmptyChecks) {
    if (filter.operator === 'is_empty') {
      return isValueMissing(valueRef);
    }

    if (filter.operator === 'is_not_empty') {
      return isValuePresent(valueRef);
    }
  }

  const value = normalizeDateValue(filter.value);
  if (!value) {
    return null;
  }

  switch (filter.operator) {
    case 'is_equal_to':
      return eq(valueRef, value);
    case 'is_not_equal_to':
      return not(eq(valueRef, value));
    case 'is_on_or_after':
      return gte(valueRef, value);
    case 'is_on_or_before':
      return lte(valueRef, value);
    case 'is_after':
      return gt(valueRef, value);
    case 'is_before':
      return lt(valueRef, value);
    default:
      return null;
  }
};

const buildNumberFilterExpression = (
  filter: DatabaseViewFieldFilterAttributes,
  record: RecordRef,
  fieldId: string
) => {
  const fieldValue = getFieldValue<NumberValueExpression>(record, fieldId);
  if (filter.operator === 'is_empty') {
    return isValueMissing(fieldValue);
  }

  if (filter.operator === 'is_not_empty') {
    return isValuePresent(fieldValue);
  }

  if (typeof filter.value !== 'number' || Number.isNaN(filter.value)) {
    return null;
  }

  switch (filter.operator) {
    case 'is_equal_to':
      return eq(fieldValue, filter.value);
    case 'is_not_equal_to':
      return not(eq(fieldValue, filter.value));
    case 'is_greater_than':
      return gt(fieldValue, filter.value);
    case 'is_less_than':
      return lt(fieldValue, filter.value);
    case 'is_greater_than_or_equal_to':
      return gte(fieldValue, filter.value);
    case 'is_less_than_or_equal_to':
      return lte(fieldValue, filter.value);
    default:
      return null;
  }
};

const buildStringFilterExpression = (
  filter: DatabaseViewFieldFilterAttributes,
  valueRef: StringValueExpression
): BooleanExpression | null => {
  if (filter.operator === 'is_empty') {
    return isValueMissing(valueRef);
  }

  if (filter.operator === 'is_not_empty') {
    return isValuePresent(valueRef);
  }

  const value = getStringFilterValue(filter.value);
  if (!value) {
    return null;
  }

  switch (filter.operator) {
    case 'is_equal_to':
      return eq(valueRef, value);
    case 'is_not_equal_to':
      return not(eq(valueRef, value));
    case 'contains':
      return ilike(valueRef, `%${value}%`);
    case 'does_not_contain':
      return not(ilike(valueRef, `%${value}%`));
    case 'starts_with':
      return ilike(valueRef, `${value}%`);
    case 'ends_with':
      return ilike(valueRef, `%${value}`);
    default:
      return null;
  }
};

const buildArrayFieldFilterExpression = (
  filter: DatabaseViewFieldFilterAttributes,
  record: RecordRef,
  fieldId: string
): BooleanExpression | null => {
  const fieldValue = getFieldValue<ArrayValueExpression>(record, fieldId);
  if (filter.operator === 'is_empty') {
    return buildArrayIsEmpty(fieldValue);
  }

  if (filter.operator === 'is_not_empty') {
    return buildArrayIsNotEmpty(fieldValue);
  }

  if (!isStringArray(filter.value) || filter.value.length === 0) {
    return null;
  }

  if (filter.operator === 'is_in') {
    return buildArrayContains(fieldValue, filter.value);
  }

  if (filter.operator === 'is_not_in') {
    return buildArrayDoesNotContain(fieldValue, filter.value);
  }

  return null;
};

const buildSelectFilterExpression = (
  filter: DatabaseViewFieldFilterAttributes,
  record: RecordRef,
  fieldId: string
) => {
  const fieldValue = getFieldValue<StringValueExpression>(record, fieldId);
  if (filter.operator === 'is_empty') {
    return isValueMissing(fieldValue);
  }

  if (filter.operator === 'is_not_empty') {
    return isValuePresent(fieldValue);
  }

  if (!isStringArray(filter.value) || filter.value.length === 0) {
    return null;
  }

  const comparisons = filter.value.map((value) => eq(fieldValue, value));
  const combined = combineWithOr(comparisons);

  if (!combined) {
    return null;
  }

  return filter.operator === 'is_in' ? combined : not(combined);
};

const getFieldValue = <T = FieldValuePrimitive,>(
  record: RecordRef,
  fieldId: string
): T => {
  return record.fields[fieldId]?.value as unknown as T;
};

const buildArrayIsEmpty = (
  valueRef: ArrayValueExpression
): BooleanExpression => {
  return or(isValueMissing(valueRef), eq(length(coalesce(valueRef, [])), 0));
};

const buildArrayIsNotEmpty = (
  valueRef: ArrayValueExpression
): BooleanExpression => {
  return gt(length(coalesce(valueRef, [])), 0);
};

const buildArrayContains = (
  valueRef: ArrayValueExpression,
  values: readonly string[]
): BooleanExpression | null => {
  if (values.length === 0) {
    return null;
  }

  const normalized = coalesce(valueRef, [] as string[]);
  const expressions = values.map((value) => inArray(value, normalized));
  return combineWithOr(expressions);
};

const buildArrayDoesNotContain = (
  valueRef: ArrayValueExpression,
  values: readonly string[]
): BooleanExpression | null => {
  const contains = buildArrayContains(valueRef, values);
  return contains ? not(contains) : null;
};

const combineWithAnd = (
  expressions: BooleanExpression[]
): BooleanExpression | null => {
  if (expressions.length === 0) {
    return null;
  }

  let result: BooleanExpression | null = null;
  for (const expression of expressions) {
    result = result ? and(result, expression) : expression;
  }

  return result;
};

const combineWithOr = (
  expressions: BooleanExpression[]
): BooleanExpression | null => {
  if (expressions.length === 0) {
    return null;
  }

  let result: BooleanExpression | null = null;
  for (const expression of expressions) {
    result = result ? or(result, expression) : expression;
  }

  return result;
};

const isValueMissing = (value: unknown): BooleanExpression => {
  return or(isNull(value as never), isUndefined(value as never));
};

const isValuePresent = (value: unknown): BooleanExpression => {
  return not(isValueMissing(value));
};

const getStringFilterValue = (value: unknown): string | null => {
  if (typeof value !== 'string') {
    return null;
  }

  return value.length > 0 ? value : null;
};

const normalizeDateValue = (value: unknown): string | null => {
  if (typeof value !== 'string') {
    return null;
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return null;
  }

  return date.toISOString().split('T')[0] ?? null;
};

// Match SQLite lower()/instr() on shared rows, including literal % and _.
export function matchesRecordName(keyword: string) {
  const fold = (value: string) =>
    value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  const term = fold(keyword);
  return (row: LocalRecordNode) => fold(row.name ?? '').includes(term);
}
