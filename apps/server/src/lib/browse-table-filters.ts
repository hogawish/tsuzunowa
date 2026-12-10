import { sql, type RawBuilder, type SqlBool } from 'kysely';

import {
  SpecialId,
  type DatabaseViewFieldFilterAttributes,
  type DatabaseViewFilterAttributes,
  type FieldAttributes,
} from '@colanode/core';

type Predicate = RawBuilder<SqlBool>;
type FieldValue = RawBuilder<unknown>;
type UnsupportedReason =
  | 'field_not_found'
  | 'field_type'
  | 'operator'
  | 'value';
type Leaf = Predicate | null | UnsupportedReason;

export type BrowseTableFilterResult =
  | { kind: 'supported'; predicate: Predicate | null }
  | {
      kind: 'unsupported';
      reason: UnsupportedReason;
      filterId: string;
      fieldId: string;
      operator: string;
    };

const numberOperators = new Map([
  ['is_equal_to', '='],
  ['is_not_equal_to', '<>'],
  ['is_greater_than', '>'],
  ['is_less_than', '<'],
  ['is_greater_than_or_equal_to', '>='],
  ['is_less_than_or_equal_to', '<='],
]);

const patterns = new Map<string, (value: string) => string>([
  ['contains', (value) => `%${value}%`],
  ['does_not_contain', (value) => `%${value}%`],
  ['starts_with', (value) => `${value}%`],
  ['ends_with', (value) => `%${value}`],
]);

// PostgreSQL text cannot represent a NUL or an unpaired UTF-16 surrogate.
const isPostgresText = (value: string) =>
  value.isWellFormed() && !value.includes('\0');

const stringPredicate = (
  cell: FieldValue,
  { operator, value }: DatabaseViewFieldFilterAttributes
): Leaf => {
  const pattern = patterns.get(operator);
  if (!pattern && operator !== 'is_equal_to' && operator !== 'is_not_equal_to')
    return 'operator';
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !isPostgresText(value)) return 'value';

  if (!pattern) {
    const equal = sql<SqlBool>`${cell} = to_jsonb(${value}::text)`;
    return operator === 'is_equal_to' ? equal : sql<SqlBool>`not (${equal})`;
  }

  // The Table evaluator treats % and _ as wildcards and backslash literally.
  // Keep SQL UNKNOWN for missing cells, including under negative predicates.
  const matches = sql<SqlBool>`case
    when ${cell} is null then null
    when jsonb_typeof(${cell}) = 'string' then
      (${cell} #>> '{}') ilike ${pattern(value)} escape ''
    else false
  end`;
  return operator === 'does_not_contain'
    ? sql<SqlBool>`not (${matches})`
    : matches;
};

const numberPredicate = (
  cell: FieldValue,
  { operator, value }: DatabaseViewFieldFilterAttributes
): Leaf => {
  const comparison = numberOperators.get(operator);
  if (!comparison) return 'operator';
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'value';

  const symbol = sql.raw(comparison);
  if (operator === 'is_equal_to' || operator === 'is_not_equal_to')
    return sql<SqlBool>`${cell} ${symbol} to_jsonb(${value}::numeric)`;

  return sql<SqlBool>`(case when jsonb_typeof(${cell}) = 'number'
    then ${cell}::numeric end) ${symbol} ${value}::numeric`;
};

const selectPredicate = (
  cell: FieldValue,
  { operator, value }: DatabaseViewFieldFilterAttributes,
  multiple: boolean
): Leaf => {
  if (operator !== 'is_in' && operator !== 'is_not_in') return 'operator';
  if (value == null) return null;
  if (!Array.isArray(value) || !value.every(isPostgresText)) return 'value';
  if (!value.length) return null;

  // A missing single-select is UNKNOWN. A missing multi-select is an empty array.
  const matches = multiple
    ? sql<SqlBool>`case when jsonb_typeof(${cell}) = 'array'
        then ${cell} ?| ${value}::text[] else false end`
    : sql<SqlBool>`(jsonb_typeof(${cell}) = 'string'
        and (${cell} #>> '{}') collate "C" = any(${value}::text[]))`;
  return operator === 'is_in' ? matches : sql<SqlBool>`not (${matches})`;
};

const fieldPredicate = (
  filter: DatabaseViewFieldFilterAttributes,
  fields: ReadonlyMap<string, FieldAttributes>
): Leaf => {
  const name = filter.fieldId === SpecialId.Name;
  const field = fields.get(filter.fieldId);
  const type = name ? 'text' : field?.type;
  if (!type) return 'field_not_found';

  // JSON null and a missing path both mean missing in the client. Keep stored
  // empty strings as values and use path segments so field IDs are parameters.
  const path = name ? ['name'] : ['fields', filter.fieldId, 'value'];
  const cell = sql`nullif(n.attributes #> ${path}::text[], 'null'::jsonb)`;
  const { operator } = filter;
  if (type === 'boolean') {
    if (operator === 'is_true') return sql<SqlBool>`${cell} = 'true'::jsonb`;
    if (operator === 'is_false')
      return sql<SqlBool>`(${cell} = 'false'::jsonb or ${cell} is null)`;
    return 'operator';
  }
  if (
    type !== 'text' &&
    type !== 'number' &&
    type !== 'select' &&
    type !== 'multi_select'
  )
    return 'field_type';

  if (operator === 'is_empty' || operator === 'is_not_empty') {
    if (type === 'multi_select') {
      const nonempty = sql<SqlBool>`case jsonb_typeof(${cell})
        when 'array' then jsonb_array_length(${cell}) > 0
        when 'string' then (${cell} #>> '{}') <> ''
        else false
      end`;
      return operator === 'is_empty'
        ? sql<SqlBool>`not (${nonempty})`
        : nonempty;
    }
    return operator === 'is_empty'
      ? sql<SqlBool>`${cell} is null`
      : sql<SqlBool>`${cell} is not null`;
  }

  if (type === 'text') return stringPredicate(cell, filter);
  if (type === 'number') return numberPredicate(cell, filter);
  return selectPredicate(cell, filter, type === 'multi_select');
};

/** Build only the saved filter condition; the caller supplies the authorized row scope. */
export const buildBrowseTableFilterPredicate = (
  filters: readonly DatabaseViewFilterAttributes[],
  fields: Readonly<Record<string, FieldAttributes>>
): BrowseTableFilterResult => {
  const fieldsById = new Map(
    Object.values(fields).map((field) => [field.id, field])
  );
  const conditions: Predicate[] = [];
  for (const filter of filters) {
    const clauses: Predicate[] = [];
    for (const item of filter.type === 'group' ? filter.filters : [filter]) {
      const clause = fieldPredicate(item, fieldsById);
      if (typeof clause === 'string') {
        return {
          kind: 'unsupported',
          reason: clause,
          filterId: item.id,
          fieldId: item.fieldId,
          operator: item.operator,
        };
      }
      if (clause) clauses.push(sql<SqlBool>`(${clause})`);
    }

    // Incomplete known controls and empty groups have no effect in the Table.
    if (!clauses.length) continue;
    const separator =
      filter.type === 'group' && filter.operator === 'or'
        ? sql` or `
        : sql` and `;
    conditions.push(sql<SqlBool>`(${sql.join(clauses, separator)})`);
  }

  return {
    kind: 'supported',
    predicate: conditions.length
      ? sql<SqlBool>`(${sql.join(conditions, sql` and `)})`
      : null,
  };
};
