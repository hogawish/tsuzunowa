import {
  parseLoadSubsetOptions,
  type LoadSubsetOptions,
} from '@tanstack/react-db';

type SubsetOptions = LoadSubsetOptions | undefined;
type Expression = NonNullable<NonNullable<SubsetOptions>['where']>;

// The local SQL adapter accepts a flat AND of simple comparisons. Keep only
// necessary conjuncts here; the live query still evaluates the complete filter.
const supportedOperators = new Set([
  'eq',
  'not_eq',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'isNull',
  'isUndefined',
  'not_isNull',
]);

type SubsetFilters = ReturnType<typeof parseLoadSubsetOptions>['filters'];

/**
 * Tells whether a node could belong to a subset. It may say yes to a node the
 * query then leaves out, but never no to one it would show: only comparisons
 * of a plain property with fixed strings are decided here.
 */
export const buildNodeSubsetMatcher = (filters: SubsetFilters) => {
  const checks: { field: string; values: Set<unknown> }[] = [];
  for (const { field, operator, value } of filters) {
    const values =
      operator === 'eq' ? [value] : operator === 'in' ? value : undefined;
    if (
      field.length === 1 &&
      Array.isArray(values) &&
      values.every((item) => typeof item === 'string')
    )
      checks.push({ field: String(field[0]), values: new Set(values) });
  }
  return (node: object) =>
    checks.every(({ field, values }) =>
      values.has((node as Record<string, unknown>)[field])
    );
};

// Nothing equals a value that is not known yet, such as the page of a screen
// that shows none. The parser leaves such a comparison out, which would turn
// "nothing" into "everything".
const matchesNothing = (expression: Expression) =>
  expression.type === 'func' &&
  expression.name === 'eq' &&
  expression.args.some((arg) => arg.type === 'val' && arg.value == null);

export const parseNodeSubset = (options: SubsetOptions) => {
  const filters: ReturnType<typeof parseLoadSubsetOptions>['filters'] = [];
  let complete = true;
  let empty = false;
  const visit = (expression: Expression) => {
    if (expression.type === 'func' && expression.name === 'and') {
      expression.args.forEach((arg) => visit(arg as Expression));
      return;
    }
    if (matchesNothing(expression)) {
      empty = true;
      return;
    }
    try {
      const parsed = parseLoadSubsetOptions({ where: expression }).filters;
      if (parsed.length === 0) complete = false;
      for (const filter of parsed) {
        // IDs are non-null strings, so NOT IN on an explicit ID list has
        // the same meaning in SQLite and the live query. This lets an
        // ordered view request a limited unsaved tail without reading all rows.
        const excludesIds =
          filter.operator === 'not_in' &&
          filter.field.length === 1 &&
          filter.field[0] === 'id' &&
          Array.isArray(filter.value) &&
          filter.value.every((value) => typeof value === 'string');
        if (supportedOperators.has(filter.operator) || excludesIds)
          filters.push(filter);
        else complete = false;
      }
    } catch {
      // Never flatten OR to AND or apply just one of its alternatives.
      complete = false;
    }
  };
  if (options?.where) visit(options.where);
  let sorts: ReturnType<typeof parseLoadSubsetOptions>['sorts'] = [];
  try {
    sorts = parseLoadSubsetOptions({ orderBy: options?.orderBy }).sorts;
  } catch {
    complete = false;
  }
  return {
    /** No node can match, so there is nothing to read. */
    empty,
    filters,
    sorts,
    // The backend reads a sorted prefix and upserts it by ID. An expansion
    // asks for the next window, so include the preceding offset in that
    // prefix; otherwise it just returns the already-loaded rows.
    // With only a cursor or an inexact filter, read the matching superset.
    limit:
      complete &&
      options?.limit !== undefined &&
      (!options.cursor || options.offset !== undefined)
        ? (options.offset ?? 0) + options.limit
        : undefined,
  };
};
