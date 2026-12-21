import { parseLoadSubsetOptions } from '@tanstack/react-db';

type SubsetOptions = Parameters<typeof parseLoadSubsetOptions>[0];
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

export const parseNodeSubset = (options: SubsetOptions) => {
  const filters: ReturnType<typeof parseLoadSubsetOptions>['filters'] = [];
  let complete = true;
  const visit = (expression: Expression) => {
    if (expression.type === 'func' && expression.name === 'and') {
      expression.args.forEach((arg) => visit(arg as Expression));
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
    filters,
    sorts,
    // Limiting a superset before local evaluation can hide matching records.
    limit: complete ? options?.limit : undefined,
  };
};
