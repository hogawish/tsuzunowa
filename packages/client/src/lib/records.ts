import { RawBuilder, sql } from 'kysely';

import {
  BooleanFieldAttributes,
  CreatedAtFieldAttributes,
  DateFieldAttributes,
  EmailFieldAttributes,
  FieldAttributes,
  isStringArray,
  notConvertedOperator,
  previousFieldIds,
  PhoneFieldAttributes,
  SelectFieldAttributes,
  TextFieldAttributes,
  UrlFieldAttributes,
  DatabaseViewFieldFilterAttributes,
  DatabaseViewFilterAttributes,
  DatabaseViewGroupFilterAttributes,
  DatabaseViewSortAttributes,
  MultiSelectFieldAttributes,
  SpecialId,
  CollaboratorFieldAttributes,
  CreatedByFieldAttributes,
  UpdatedAtFieldAttributes,
  UpdatedByFieldAttributes,
  RelationFieldAttributes,
} from '@colanode/core';

import { fieldPropertySql } from './record-field-sql';
import type { Rollups } from './rollups';

type SqliteOperator =
  | '='
  | '!='
  | '>'
  | '<'
  | '>='
  | '<='
  | 'LIKE'
  | 'NOT LIKE'
  | 'IS'
  | 'IS NOT'
  | 'IN'
  | 'NOT IN';

export const buildFiltersQuery = (
  filters: DatabaseViewFilterAttributes[],
  fields: Record<string, FieldAttributes>,
  userId: string,
  rollups?: Rollups['sql']
): RawBuilder<unknown> => {
  if (filters.length === 0) {
    return sql``;
  }

  const filterQueries = filters
    .map((filter) => buildFilterQuery(filter, fields, userId, rollups))
    .filter((query) => query !== null);

  if (filterQueries.length === 0) {
    return sql``;
  }

  // Each filter is wrapped in its own parentheses: some builders return a bare
  // `x OR y` (the array emptiness checks), which would otherwise bind loosely
  // and change the meaning of the whole expression.
  return sql`AND (${sql.join(
    filterQueries.map((query) => sql`(${query})`),
    sql` AND `
  )})`;
};

const buildFilterQuery = (
  filter: DatabaseViewFilterAttributes,
  fields: Record<string, FieldAttributes>,
  userId: string,
  rollups?: Rollups['sql']
): RawBuilder<unknown> | null => {
  if (filter.type === 'group') {
    return buildGroupFilterQuery(filter, fields, userId, rollups);
  }

  if (filter.fieldId === SpecialId.Name) {
    return buildNameFilterQuery(filter);
  }

  const field = fields[filter.fieldId];
  if (!field) {
    return null;
  }

  if (filter.operator === notConvertedOperator) {
    const earlier = previousFieldIds(field);
    if (!earlier.length) return null;
    // A list with nothing in it is read as the text [].
    const held = earlier.map((id) =>
      buildFieldFilterQuery(id, 'NOT IN', sql`('', '[]')`)
    );
    return sql`${buildFieldFilterQuery(field.id, 'IS', sql`NULL`)} AND (${sql.join(held, sql` OR `)})`;
  }

  switch (field.type) {
    case 'boolean':
      return buildBooleanFilterQuery(filter, field);
    case 'collaborator':
      return buildCollaboratorFilterQuery(filter, field, userId);
    case 'created_at':
      return buildCreatedAtFilterQuery(filter, field);
    case 'created_by':
      return buildCreatedByFilterQuery(filter, field, userId);
    case 'date':
      return buildDateFilterQuery(filter, field);
    case 'email':
      return buildEmailFilterQuery(filter, field);
    case 'file':
      return null;
    case 'multi_select':
      return buildMultiSelectFilterQuery(filter, field);
    case 'number':
      return buildNumberFilterQuery(filter, fieldValueSql(field.id));
    case 'rollup':
      return buildNumberFilterQuery(
        filter,
        rollups?.get(field.id) ?? sql`NULL`
      );
    case 'phone':
      return buildPhoneFilterQuery(filter, field);
    case 'relation':
      return buildRelationFilterQuery(filter, field);
    case 'select':
      return buildSelectFilterQuery(filter, field);
    case 'text':
      return buildTextFilterQuery(filter, field);
    case 'url':
      return buildUrlFilterQuery(filter, field);
    case 'updated_at':
      return buildUpdatedAtFilterQuery(filter, field);
    case 'updated_by':
      return buildUpdatedByFilterQuery(filter, field, userId);
    default:
      return null;
  }
};

const buildGroupFilterQuery = (
  filter: DatabaseViewGroupFilterAttributes,
  fields: Record<string, FieldAttributes>,
  userId: string,
  rollups?: Rollups['sql']
): RawBuilder<unknown> | null => {
  if (filter.filters.length === 0) {
    return null;
  }

  const filterQueries = filter.filters
    .map((child) => buildFilterQuery(child, fields, userId, rollups))
    .filter((query): query is RawBuilder<unknown> => query !== null);

  if (filterQueries.length === 0) {
    return null;
  }

  // A filter we cannot translate is dropped by the code above. Dropping a
  // branch cuts in opposite directions for the two operators, and when we
  // cannot reproduce a group exactly we would rather show records that should
  // have been filtered out than hide records the view is meant to show:
  //
  // - AND: every branch narrows, so a partial group matches a superset of what
  //   the whole group would match. Keeping the branches we could build is the
  //   wider result, so we keep them.
  // - OR: every branch widens, so a partial group matches a subset - records
  //   that belong in the view would disappear. We therefore drop the whole
  //   group, which leaves the view wider than intended instead of narrower.
  if (
    filter.operator === 'or' &&
    filterQueries.length < filter.filters.length
  ) {
    return null;
  }

  const separator = filter.operator === 'or' ? sql` OR ` : sql` AND `;
  return sql`(${sql.join(
    filterQueries.map((query) => sql`(${query})`),
    separator
  )})`;
};

const buildNameFilterQuery = (
  filter: DatabaseViewFieldFilterAttributes
): RawBuilder<unknown> | null => {
  if (filter.operator === 'is_empty') {
    return buildAttributeFilterQuery('name', 'IS', sql`NULL`);
  }

  if (filter.operator === 'is_not_empty') {
    return buildAttributeFilterQuery('name', 'IS NOT', sql`NULL`);
  }

  if (filter.value === null) {
    return null;
  }

  if (typeof filter.value !== 'string') {
    return null;
  }

  const value = filter.value as string;
  if (!value || value.length === 0) {
    return null;
  }

  switch (filter.operator) {
    case 'is_equal_to':
      return buildAttributeFilterQuery('name', '=', sql`${value}`);
    case 'is_not_equal_to':
      return buildAttributeFilterQuery('name', '!=', sql`${value}`);
    case 'contains':
      return buildAttributeFilterQuery('name', 'LIKE', sql`${`%${value}%`}`);
    case 'does_not_contain':
      return buildAttributeFilterQuery(
        'name',
        'NOT LIKE',
        sql`${`%${value}%`}`
      );
    case 'starts_with':
      return buildAttributeFilterQuery('name', 'LIKE', sql`${`${value}%`}`);
    case 'ends_with':
      return buildAttributeFilterQuery('name', 'LIKE', sql`${`%${value}`}`);
    default:
      return null;
  }
};

const buildBooleanFilterQuery = (
  filter: DatabaseViewFieldFilterAttributes,
  field: BooleanFieldAttributes
): RawBuilder<unknown> | null => {
  if (filter.operator === 'is_true') {
    return buildFieldFilterQuery(field.id, '=', sql`1`);
  }

  if (filter.operator === 'is_false') {
    return sql`(${buildFieldFilterQuery(field.id, '=', sql`0`)} OR ${buildFieldFilterQuery(field.id, 'IS', sql`NULL`)})`;
  }

  return null;
};

const buildCollaboratorFilterQuery = (
  filter: DatabaseViewFieldFilterAttributes,
  field: CollaboratorFieldAttributes,
  userId: string
): RawBuilder<unknown> | null => {
  if (filter.operator === 'is_empty') {
    return buildFieldArrayIsEmptyFilterQuery(field.id);
  }

  if (filter.operator === 'is_not_empty') {
    return buildFieldArrayIsNotEmptyFilterQuery(field.id);
  }

  if (filter.operator === 'is_me') {
    return buildArrayFieldContainsFilterQuery(field.id, [userId]);
  }

  if (filter.operator === 'is_not_me') {
    return buildArrayFieldDoesNotContainFilterQuery(field.id, [userId]);
  }

  if (!isStringArray(filter.value)) {
    return null;
  }

  if (filter.value.length === 0) {
    return null;
  }

  switch (filter.operator) {
    case 'is_in':
      return buildArrayFieldContainsFilterQuery(field.id, filter.value);
    case 'is_not_in':
      return buildArrayFieldDoesNotContainFilterQuery(field.id, filter.value);
    default:
      return null;
  }
};

const fieldValueSql = (fieldId: string) =>
  fieldPropertySql('n', fieldId, 'value');

const buildNumberFilterQuery = (
  filter: DatabaseViewFieldFilterAttributes,
  column: RawBuilder<unknown>
): RawBuilder<unknown> | null => {
  if (filter.operator === 'is_empty') {
    return sql`${column} IS NULL`;
  }

  if (filter.operator === 'is_not_empty') {
    return sql`${column} IS NOT NULL`;
  }

  if (filter.value === null) {
    return null;
  }

  if (typeof filter.value !== 'number') {
    return null;
  }

  const value = filter.value as number;
  if (!Number.isFinite(value)) {
    return null;
  }

  switch (filter.operator) {
    case 'is_equal_to':
      return sql`${column} = ${value}`;
    case 'is_not_equal_to':
      return sql`${column} != ${value}`;
    case 'is_greater_than':
      return sql`${column} > ${value}`;
    case 'is_less_than':
      return sql`${column} < ${value}`;
    case 'is_greater_than_or_equal_to':
      return sql`${column} >= ${value}`;
    case 'is_less_than_or_equal_to':
      return sql`${column} <= ${value}`;
    default:
      return null;
  }
};

const buildTextFilterQuery = (
  filter: DatabaseViewFieldFilterAttributes,
  field: TextFieldAttributes
): RawBuilder<unknown> | null => {
  if (filter.operator === 'is_empty') {
    return buildFieldFilterQuery(field.id, 'IS', sql`NULL`);
  }

  if (filter.operator === 'is_not_empty') {
    return buildFieldFilterQuery(field.id, 'IS NOT', sql`NULL`);
  }

  if (filter.value === null) {
    return null;
  }

  if (typeof filter.value !== 'string') {
    return null;
  }

  const value = filter.value as string;
  if (!value || value.length === 0) {
    return null;
  }

  switch (filter.operator) {
    case 'is_equal_to':
      return buildFieldFilterQuery(field.id, '=', sql`${value}`);
    case 'is_not_equal_to':
      return buildFieldFilterQuery(field.id, '!=', sql`${value}`);
    case 'contains':
      return buildFieldFilterQuery(field.id, 'LIKE', sql`${`%${value}%`}`);
    case 'does_not_contain':
      return buildFieldFilterQuery(field.id, 'NOT LIKE', sql`${`%${value}%`}`);
    case 'starts_with':
      return buildFieldFilterQuery(field.id, 'LIKE', sql`${`${value}%`}`);
    case 'ends_with':
      return buildFieldFilterQuery(field.id, 'LIKE', sql`${`%${value}`}`);
    default:
      return null;
  }
};

const buildEmailFilterQuery = (
  filter: DatabaseViewFieldFilterAttributes,
  field: EmailFieldAttributes
): RawBuilder<unknown> | null => {
  if (filter.operator === 'is_empty') {
    return buildFieldFilterQuery(field.id, 'IS', sql`NULL`);
  }

  if (filter.operator === 'is_not_empty') {
    return buildFieldFilterQuery(field.id, 'IS NOT', sql`NULL`);
  }

  if (filter.value === null) {
    return null;
  }

  if (typeof filter.value !== 'string') {
    return null;
  }

  const value = filter.value as string;
  if (!value || value.length === 0) {
    return null;
  }

  switch (filter.operator) {
    case 'is_equal_to':
      return buildFieldFilterQuery(field.id, '=', sql`${value}`);
    case 'is_not_equal_to':
      return buildFieldFilterQuery(field.id, '!=', sql`${value}`);
    case 'contains':
      return buildFieldFilterQuery(field.id, 'LIKE', sql`${`%${value}%`}`);
    case 'does_not_contain':
      return buildFieldFilterQuery(field.id, 'NOT LIKE', sql`${`%${value}%`}`);
    case 'starts_with':
      return buildFieldFilterQuery(field.id, 'LIKE', sql`${`${value}%`}`);
    case 'ends_with':
      return buildFieldFilterQuery(field.id, 'LIKE', sql`${`%${value}`}`);
    default:
      return null;
  }
};

const buildPhoneFilterQuery = (
  filter: DatabaseViewFieldFilterAttributes,
  field: PhoneFieldAttributes
): RawBuilder<unknown> | null => {
  if (filter.operator === 'is_empty') {
    return buildFieldFilterQuery(field.id, 'IS', sql`NULL`);
  }

  if (filter.operator === 'is_not_empty') {
    return buildFieldFilterQuery(field.id, 'IS NOT', sql`NULL`);
  }

  if (filter.value === null) {
    return null;
  }

  if (typeof filter.value !== 'string') {
    return null;
  }

  const value = filter.value as string;
  if (!value || value.length === 0) {
    return null;
  }

  switch (filter.operator) {
    case 'is_equal_to':
      return buildFieldFilterQuery(field.id, '=', sql`${value}`);
    case 'is_not_equal_to':
      return buildFieldFilterQuery(field.id, '!=', sql`${value}`);
    case 'contains':
      return buildFieldFilterQuery(field.id, 'LIKE', sql`${`%${value}%`}`);
    case 'does_not_contain':
      return buildFieldFilterQuery(field.id, 'NOT LIKE', sql`${`%${value}%`}`);
    case 'starts_with':
      return buildFieldFilterQuery(field.id, 'LIKE', sql`${`${value}%`}`);
    case 'ends_with':
      return buildFieldFilterQuery(field.id, 'LIKE', sql`${`%${value}`}`);
    default:
      return null;
  }
};

const buildRelationFilterQuery = (
  filter: DatabaseViewFieldFilterAttributes,
  field: RelationFieldAttributes
): RawBuilder<unknown> | null => {
  if (filter.operator === 'is_empty') {
    return buildFieldArrayIsEmptyFilterQuery(field.id);
  }

  if (filter.operator === 'is_not_empty') {
    return buildFieldArrayIsNotEmptyFilterQuery(field.id);
  }

  if (!isStringArray(filter.value)) {
    return null;
  }

  if (filter.value.length === 0) {
    return null;
  }

  switch (filter.operator) {
    case 'is_in':
      return buildArrayFieldContainsFilterQuery(field.id, filter.value);
    case 'is_not_in':
      return buildArrayFieldDoesNotContainFilterQuery(field.id, filter.value);
    default:
      return null;
  }
};

const buildUrlFilterQuery = (
  filter: DatabaseViewFieldFilterAttributes,
  field: UrlFieldAttributes
): RawBuilder<unknown> | null => {
  if (filter.operator === 'is_empty') {
    return buildFieldFilterQuery(field.id, 'IS', sql`NULL`);
  }

  if (filter.operator === 'is_not_empty') {
    return buildFieldFilterQuery(field.id, 'IS NOT', sql`NULL`);
  }

  if (filter.value === null) {
    return null;
  }

  if (typeof filter.value !== 'string') {
    return null;
  }

  const value = filter.value as string;
  if (!value || value.length === 0) {
    return null;
  }

  switch (filter.operator) {
    case 'is_equal_to':
      return buildFieldFilterQuery(field.id, '=', sql`${value}`);
    case 'is_not_equal_to':
      return buildFieldFilterQuery(field.id, '!=', sql`${value}`);
    case 'contains':
      return buildFieldFilterQuery(field.id, 'LIKE', sql`${`%${value}%`}`);
    case 'does_not_contain':
      return buildFieldFilterQuery(field.id, 'NOT LIKE', sql`${`%${value}%`}`);
    case 'starts_with':
      return buildFieldFilterQuery(field.id, 'LIKE', sql`${`${value}%`}`);
    case 'ends_with':
      return buildFieldFilterQuery(field.id, 'LIKE', sql`${`%${value}`}`);
    default:
      return null;
  }
};

const buildSelectFilterQuery = (
  filter: DatabaseViewFieldFilterAttributes,
  field: SelectFieldAttributes
): RawBuilder<unknown> | null => {
  if (filter.operator === 'is_empty') {
    return buildFieldFilterQuery(field.id, 'IS', sql`NULL`);
  }

  if (filter.operator === 'is_not_empty') {
    return buildFieldFilterQuery(field.id, 'IS NOT', sql`NULL`);
  }

  if (!isStringArray(filter.value)) {
    return null;
  }

  if (filter.value.length === 0) {
    return null;
  }

  const values = joinIds(filter.value);
  switch (filter.operator) {
    case 'is_in':
      return buildFieldFilterQuery(field.id, 'IN', sql`(${values})`);
    case 'is_not_in':
      return buildFieldFilterQuery(field.id, 'NOT IN', sql`(${values})`);
    default:
      return null;
  }
};

const buildMultiSelectFilterQuery = (
  filter: DatabaseViewFieldFilterAttributes,
  field: MultiSelectFieldAttributes
): RawBuilder<unknown> | null => {
  if (filter.operator === 'is_empty') {
    return buildFieldArrayIsEmptyFilterQuery(field.id);
  }

  if (filter.operator === 'is_not_empty') {
    return buildFieldArrayIsNotEmptyFilterQuery(field.id);
  }

  if (!isStringArray(filter.value)) {
    return null;
  }

  if (filter.value.length === 0) {
    return null;
  }

  switch (filter.operator) {
    case 'is_in':
      return buildArrayFieldContainsFilterQuery(field.id, filter.value);
    case 'is_not_in':
      return buildArrayFieldDoesNotContainFilterQuery(field.id, filter.value);
    default:
      return null;
  }
};

const buildDateFilterQuery = (
  filter: DatabaseViewFieldFilterAttributes,
  field: DateFieldAttributes
): RawBuilder<unknown> | null => {
  if (filter.operator === 'is_empty') {
    return buildFieldFilterQuery(field.id, 'IS', sql`NULL`);
  }

  if (filter.operator === 'is_not_empty') {
    return buildFieldFilterQuery(field.id, 'IS NOT', sql`NULL`);
  }

  if (filter.value === null) {
    return null;
  }

  if (typeof filter.value !== 'string') {
    return null;
  }

  const date = new Date(filter.value);
  if (isNaN(date.getTime())) {
    return null;
  }

  const dateString = date.toISOString().split('T')[0];

  switch (filter.operator) {
    case 'is_equal_to':
      return buildFieldFilterQuery(field.id, '=', sql`${dateString}`);
    case 'is_not_equal_to':
      return buildFieldFilterQuery(field.id, '!=', sql`${dateString}`);
    case 'is_on_or_after':
      return buildFieldFilterQuery(field.id, '>=', sql`${dateString}`);
    case 'is_on_or_before':
      return buildFieldFilterQuery(field.id, '<=', sql`${dateString}`);
    case 'is_after':
      return buildFieldFilterQuery(field.id, '>', sql`${dateString}`);
    case 'is_before':
      return buildFieldFilterQuery(field.id, '<', sql`${dateString}`);
    default:
      return null;
  }
};

const buildCreatedAtFilterQuery = (
  filter: DatabaseViewFieldFilterAttributes,
  _: CreatedAtFieldAttributes
): RawBuilder<unknown> | null => {
  if (filter.value === null) {
    return null;
  }

  if (typeof filter.value !== 'string') {
    return null;
  }

  const date = new Date(filter.value);
  if (isNaN(date.getTime())) {
    return null;
  }

  const dateString = date.toISOString().split('T')[0];

  switch (filter.operator) {
    case 'is_equal_to':
      return buildColumnFilterQuery('created_at', '=', sql`${dateString}`);
    case 'is_not_equal_to':
      return buildColumnFilterQuery('created_at', '!=', sql`${dateString}`);
    case 'is_on_or_after':
      return buildColumnFilterQuery('created_at', '>=', sql`${dateString}`);
    case 'is_on_or_before':
      return buildColumnFilterQuery('created_at', '<=', sql`${dateString}`);
    case 'is_after':
      return buildColumnFilterQuery('created_at', '>', sql`${dateString}`);
    case 'is_before':
      return buildColumnFilterQuery('created_at', '<', sql`${dateString}`);
    default:
      return null;
  }
};

const buildCreatedByFilterQuery = (
  filter: DatabaseViewFieldFilterAttributes,
  _: CreatedByFieldAttributes,
  userId: string
): RawBuilder<unknown> | null => {
  if (filter.operator === 'is_me') {
    return buildColumnFilterQuery('created_by', '=', sql`${userId}`);
  }

  if (filter.operator === 'is_not_me') {
    return buildColumnFilterQuery('created_by', '!=', sql`${userId}`);
  }

  if (!isStringArray(filter.value)) {
    return null;
  }

  if (filter.value.length === 0) {
    return null;
  }

  switch (filter.operator) {
    case 'is_in':
      return buildColumnFilterQuery(
        'created_by',
        'IN',
        sql`(${joinIds(filter.value)})`
      );
    case 'is_not_in':
      return buildColumnFilterQuery(
        'created_by',
        'NOT IN',
        sql`(${joinIds(filter.value)})`
      );
    default:
      return null;
  }
};

const buildUpdatedAtFilterQuery = (
  filter: DatabaseViewFieldFilterAttributes,
  _: UpdatedAtFieldAttributes
): RawBuilder<unknown> | null => {
  if (filter.operator === 'is_empty') {
    return buildColumnFilterQuery('updated_at', 'IS', sql`NULL`);
  }

  if (filter.operator === 'is_not_empty') {
    return buildColumnFilterQuery('updated_at', 'IS NOT', sql`NULL`);
  }

  if (filter.value === null) {
    return null;
  }

  if (typeof filter.value !== 'string') {
    return null;
  }

  const date = new Date(filter.value);
  if (isNaN(date.getTime())) {
    return null;
  }

  const dateString = date.toISOString().split('T')[0];

  switch (filter.operator) {
    case 'is_equal_to':
      return buildColumnFilterQuery('updated_at', '=', sql`${dateString}`);
    case 'is_not_equal_to':
      return buildColumnFilterQuery('updated_at', '!=', sql`${dateString}`);
    case 'is_on_or_after':
      return buildColumnFilterQuery('updated_at', '>=', sql`${dateString}`);
    case 'is_on_or_before':
      return buildColumnFilterQuery('updated_at', '<=', sql`${dateString}`);
    case 'is_after':
      return buildColumnFilterQuery('updated_at', '>', sql`${dateString}`);
    case 'is_before':
      return buildColumnFilterQuery('updated_at', '<', sql`${dateString}`);
    default:
      return null;
  }
};

const buildUpdatedByFilterQuery = (
  filter: DatabaseViewFieldFilterAttributes,
  _: UpdatedByFieldAttributes,
  userId: string
): RawBuilder<unknown> | null => {
  if (filter.operator === 'is_empty') {
    return buildColumnFilterQuery('updated_by', 'IS', sql`NULL`);
  }

  if (filter.operator === 'is_not_empty') {
    return buildColumnFilterQuery('updated_by', 'IS NOT', sql`NULL`);
  }

  if (filter.operator === 'is_me') {
    return buildColumnFilterQuery('updated_by', '=', sql`${userId}`);
  }

  if (filter.operator === 'is_not_me') {
    return buildColumnFilterQuery('updated_by', '!=', sql`${userId}`);
  }

  if (!isStringArray(filter.value)) {
    return null;
  }

  if (filter.value.length === 0) {
    return null;
  }

  switch (filter.operator) {
    case 'is_in':
      return buildColumnFilterQuery(
        'updated_by',
        'IN',
        sql`(${joinIds(filter.value)})`
      );
    case 'is_not_in':
      return buildColumnFilterQuery(
        'updated_by',
        'NOT IN',
        sql`(${joinIds(filter.value)})`
      );
    default:
      return null;
  }
};

const buildFieldFilterQuery = (
  fieldId: string,
  operator: SqliteOperator,
  value: RawBuilder<unknown>
): RawBuilder<unknown> => {
  return buildAttributeFilterQuery(`fields.${fieldId}.value`, operator, value);
};

const buildAttributeFilterQuery = (
  attribute: string,
  operator: SqliteOperator,
  value: RawBuilder<unknown>
): RawBuilder<unknown> => {
  // Missing values remain SQL UNKNOWN, including under negation, matching
  // the live view's three-valued NOT(eq(...)) and NOT(ilike(...)).
  return sql`json_extract(n.attributes, ${'$.'.concat(attribute)}) ${sql.raw(operator)} ${value}`;
};

const buildColumnFilterQuery = (
  column: string,
  operator: SqliteOperator,
  value: RawBuilder<unknown>
): RawBuilder<unknown> => {
  return sql`${sql.ref(`n.${column}`)} ${sql.raw(operator)} ${value}`;
};

const buildFieldArrayIsEmptyFilterQuery = (
  fieldId: string
): RawBuilder<unknown> => {
  return buildAttributeArrayIsEmptyFilterQuery(`fields.${fieldId}.value`);
};

const buildAttributeArrayIsEmptyFilterQuery = (
  attribute: string
): RawBuilder<unknown> => {
  const path = '$.'.concat(attribute);
  return sql`(json_type(n.attributes, ${path}) IS NULL OR json_type(n.attributes, ${path}) = 'null' OR json_array_length(n.attributes, ${path}) = 0)`;
};

const buildFieldArrayIsNotEmptyFilterQuery = (
  fieldId: string
): RawBuilder<unknown> => {
  return buildAttributeArrayIsNotEmptyFilterQuery(`fields.${fieldId}.value`);
};

const buildAttributeArrayIsNotEmptyFilterQuery = (
  attribute: string
): RawBuilder<unknown> => {
  return sql`json_array_length(n.attributes, ${'$.'.concat(attribute)}) > 0`;
};

const buildArrayFieldContainsFilterQuery = (
  fieldId: string,
  value: string[]
): RawBuilder<unknown> => {
  return buildArrayAttributeContainsFilterQuery(
    `fields.${fieldId}.value`,
    value
  );
};

const buildArrayAttributeContainsFilterQuery = (
  attribute: string,
  value: string[]
): RawBuilder<unknown> => {
  const ids = joinIds(value);
  const path = '$.'.concat(attribute);
  return sql`EXISTS (SELECT 1 FROM json_each(n.attributes, ${path}) WHERE json_type(n.attributes, ${path}) = 'array' AND json_each.value IN (${ids}))`;
};

const buildArrayFieldDoesNotContainFilterQuery = (
  fieldId: string,
  value: string[]
): RawBuilder<unknown> => {
  return buildArrayAttributeDoesNotContainFilterQuery(
    `fields.${fieldId}.value`,
    value
  );
};

const buildArrayAttributeDoesNotContainFilterQuery = (
  attribute: string,
  value: string[]
): RawBuilder<unknown> => {
  return sql`NOT (${buildArrayAttributeContainsFilterQuery(attribute, value)})`;
};

const joinIds = (ids: string[]): RawBuilder<unknown> => {
  return sql.join(ids);
};

export const buildSortOrdersQuery = (
  sorts: DatabaseViewSortAttributes[],
  fields: Record<string, FieldAttributes>
): string => {
  return sorts
    .map((sort) => buildSortOrderQuery(sort, fields))
    .filter((query) => query !== null && query.length > 0)
    .join(', ');
};

const buildSortOrderQuery = (
  sort: DatabaseViewSortAttributes,
  fields: Record<string, FieldAttributes>
): string | null => {
  if (sort.fieldId === SpecialId.Name) {
    return `json_extract(n.attributes, '$.name') ${sort.direction}`;
  }

  const field = fields[sort.fieldId];
  if (!field) {
    return null;
  }

  if (field.type === 'created_at') {
    return `n.created_at ${sort.direction}`;
  }

  if (field.type === 'created_by') {
    return `n.created_by_id ${sort.direction}`;
  }

  return `json_extract(n.attributes, '$.fields.${field.id}.value') ${sort.direction}`;
};
