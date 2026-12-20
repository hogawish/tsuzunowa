import { parseLoadSubsetOptions } from '@tanstack/react-db';

type SubsetOptions = Parameters<typeof parseLoadSubsetOptions>[0];
type Expression = NonNullable<NonNullable<SubsetOptions>['where']>;

// The local SQL adapter accepts a flat AND of simple comparisons. Keep only
// necessary conjuncts here; the live query still evaluates the complete filter.
const unsafeInPath = /['"$[\]*.\\]/;

const pathIsPlain = (path: readonly (string | number)[]): boolean =>
  path.every((segment) => !unsafeInPath.test(String(segment)));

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

// SQLite folds case for ASCII only, so a pattern like 'CAFÉ' would match in
// the view and not in SQL, and the row would vanish under the limit. A
// character is safe when SQLite can treat it the same way: ASCII, or a
// character with no case of its own, which is most writing systems.
const foldsTheSameInSqlite = (value: unknown): boolean => {
  if (typeof value !== 'string') return false;
  for (const character of value) {
    if (character.codePointAt(0)! < 128) continue;
    if (character.toLowerCase() !== character.toUpperCase()) return false;
  }
  return true;
};

// The shared parser refuses to look at a pattern match, so this reads that
// one shape itself: the local database understands LIKE, and a view whose
// filter is "contains" is common enough that giving up its page limit means
// reading every record of the database to show fifty of them.
type Comparison = ReturnType<typeof parseLoadSubsetOptions>['filters'][number];

const asPatternFilter = (expression: Expression): Comparison | null => {
  if (expression.type !== 'func') return null;
  if (expression.name !== 'ilike' && expression.name !== 'like') return null;

  const [left, right] = expression.args as {
    type?: string;
    path?: string[];
    value?: unknown;
  }[];
  if (left?.type !== 'ref' || !left.path) return null;
  if (!pathIsPlain(left.path)) return null;
  if (right?.type !== 'val') return null;
  if (!foldsTheSameInSqlite(right.value)) return null;

  return {
    field: left.path,
    operator: expression.name,
    value: right.value,
  } as Comparison;
};

export const parseNodeSubset = (options: SubsetOptions) => {
  const filters: ReturnType<typeof parseLoadSubsetOptions>['filters'] = [];
  let complete = true;
  const visit = (expression: Expression) => {
    if (expression.type === 'func' && expression.name === 'and') {
      expression.args.forEach((arg) => visit(arg as Expression));
      return;
    }
    const pattern = asPatternFilter(expression);
    if (pattern) {
      filters.push(pattern);
      return;
    }
    try {
      const parsed = parseLoadSubsetOptions({ where: expression }).filters;
      if (parsed.length === 0) complete = false;
      for (const filter of parsed) {
        if (supportedOperators.has(filter.operator) && pathIsPlain(filter.field))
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
    if (!sorts.every((sort) => pathIsPlain(sort.field))) {
      sorts = [];
      complete = false;
    }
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
