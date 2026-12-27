import {
  findFormulaReads,
  getFormulaType,
  isFormula,
  readFormulaInput,
} from './formula-fields';
import {
  FormulaDate,
  FormulaError,
  formulaErrors,
  readFormulaResult,
  runFormula,
  type FormulaErrorCode,
  type FormulaResultType,
  type FormulaTree,
} from './formulas';
import { SpecialId } from './id';
import {
  FieldAttributes,
  RollupAggregation,
  rollupAggregations,
  RollupFieldAttributes,
} from '../registry/nodes/field';
import { FieldValue } from '../registry/nodes/field-value';

/*
 * The server works out the rollups and formulas of every row and saves the
 * results apart from the rows. Devices, exports and agents only read them. Whoever is given a
 * result is given the settings of its field too, and the other way round nobody
 * gets either who cannot read the rows behind it.
 */

type Fields = Readonly<Record<string, FieldAttributes>>;

export type RollupSource = {
  relationFieldId: string;
  databaseId: string;
  aggregation: RollupAggregation;
  /** Null when the rows are only counted. */
  targetFieldId: string | null;
};

const isAggregation = (value: unknown): value is RollupAggregation =>
  rollupAggregations.some((aggregation) => aggregation === value);

/** What a rollup reads, or null while its settings lead nowhere. */
export const getRollupSource = (
  field: RollupFieldAttributes,
  fields: Fields
): RollupSource | null => {
  if (isFormula(field)) return null;
  const relation = field.relationFieldId
    ? fields[field.relationFieldId]
    : undefined;
  if (
    relation?.type !== 'relation' ||
    !relation.databaseId ||
    !isAggregation(field.aggregation)
  )
    return null;
  const counts = field.aggregation === 'count';
  if (!counts && !field.targetFieldId) return null;
  return {
    relationFieldId: relation.id,
    databaseId: relation.databaseId,
    aggregation: field.aggregation,
    targetFieldId: counts ? null : field.targetFieldId!,
  };
};

/**
 * Whether the related database can answer. `rootId` is the space of the
 * database with the rollup: rows of another space have other readers.
 */
export const canReadRollupSource = (
  source: RollupSource,
  rootId: string,
  target: { type: string; rootId: string; fields?: Fields } | null | undefined
): boolean =>
  target?.type === 'database' &&
  target.rootId === rootId &&
  (source.targetFieldId === null ||
    target.fields?.[source.targetFieldId]?.type === 'number');

/** The rows a relation names, each once. */
export const getRelatedIds = (value: FieldValue | undefined): string[] =>
  value?.type === 'string_array' ? [...new Set(value.value)] : [];

// Adding tenths leaves a trace in the seventeenth digit. Without it a filter for
// 0.3 finds what a cell shows as 0.3.
const round = (value: number) => Number(value.toPrecision(15));

/**
 * `values` has one entry per related row, undefined for one without a number.
 * Null means there is nothing to show: no number to average or compare.
 */
export const computeRollup = (
  aggregation: RollupAggregation,
  values: readonly (number | undefined)[]
): number | null => {
  if (aggregation === 'count') return values.length;
  const numbers = values.filter((value) => value !== undefined);
  if (aggregation === 'sum')
    return round(numbers.reduce((sum, value) => sum + value, 0));
  if (numbers.length === 0) return null;
  if (aggregation === 'average')
    return round(
      numbers.reduce((sum, value) => sum + value, 0) / numbers.length
    );
  return numbers.reduce((best, value) =>
    aggregation === 'min' ? Math.min(best, value) : Math.max(best, value)
  );
};

/** 53 bits of a hash (cyrb53), short enough for every row to carry. */
const hash = (text: string): string => {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a =
    Math.imul(a ^ (a >>> 16), 2246822507) ^
    Math.imul(b ^ (b >>> 13), 3266489909);
  b =
    Math.imul(b ^ (b >>> 16), 2246822507) ^
    Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
};

/** Names what a saved result was worked out from. */
export const getRollupKey = (source: RollupSource): string =>
  hash(
    [
      source.aggregation,
      source.relationFieldId,
      source.databaseId,
      source.targetFieldId ?? '',
    ].join('|')
  );

export type FormulaSource = {
  expression: string;
  resultType: FormulaResultType;
  /** Left out when no row can have a result, for the reason in `error`. */
  tree?: FormulaTree;
  error?: FormulaErrorCode;
};

/** How a calculated field gets its value. */
export type CalculatedSource = {
  /** Names the settings, and those of the fields a formula reads. */
  key: string;
  /** The rollups behind the value: the field itself, or what a formula uses. */
  rollups: readonly RollupSource[];
} & (
  | { rollup: RollupSource; formula?: undefined }
  | { formula: FormulaSource; rollup?: undefined }
);

export type CalculatedValue =
  | number
  | string
  | boolean
  | null
  | { error: FormulaErrorCode };

export const isErrorValue = (
  value: unknown
): value is { error: FormulaErrorCode } =>
  typeof value === 'object' && value !== null && 'error' in value;

/** An error in words. A later version can have one that is not known here. */
export const getErrorText = ({ error }: { error: string }): string =>
  `Error: ${(formulaErrors as Record<string, string>)[error] ?? error}`;

/** The saved results of one row: by field, the key of its settings and the value. */
export type StoredResults = Record<
  string,
  [key: string, value: CalculatedValue]
>;

export type RollupCell = {
  /** Null is a field with nothing to show. The last one while calculating. */
  value: CalculatedValue;
  /** The value does not take every change into account yet. */
  isCalculating: boolean;
};

/** The rollups and formulas of one database, for some of its rows. */
export type RollupResults = {
  /** By row, then by field. */
  values: Record<string, Record<string, RollupCell>>;
  /**
   * Rollups whose rows this reader cannot read, or that lead nowhere, and the
   * formulas that use one.
   */
  unavailable: string[];
};

/**
 * Adds the formulas to the rollups they can use, each after those it reads. One
 * that reads anything unavailable is unavailable too, so no result tells of rows
 * that its reader cannot see.
 */
const addFormulas = (
  fields: Fields,
  sources: Map<string, CalculatedSource>,
  unavailable: string[]
) => {
  const reads = findFormulaReads(fields);
  const keys = new Map<string, string>();
  const describe = (id: string): unknown[] => {
    const field = fields[id];
    if (isFormula(field)) return [id, getKey(id)];
    if (field?.type === 'select')
      return [
        id,
        Object.values(field.options ?? {})
          .map((option) => [option.id, option.name])
          .sort(),
      ];
    return [id, sources.get(id)?.key ?? field?.type];
  };
  const isCycle = (id: string) => reads.get(id)!.all.has(id);
  const getKey = (id: string): string => {
    const known = keys.get(id);
    if (known) return known;
    const field = fields[id] as RollupFieldAttributes;
    const { all } = reads.get(id)!;
    const key = hash(
      JSON.stringify([
        field.expression,
        getFormulaType(field),
        isCycle(id) ? 'cycle' : [...all].map(describe),
      ])
    );
    keys.set(id, key);
    return key;
  };
  const order = (id: string) => (isCycle(id) ? -1 : reads.get(id)!.all.size);

  for (const id of [...reads.keys()].sort((a, b) => order(a) - order(b))) {
    const field = fields[id] as RollupFieldAttributes;
    const { parsed, all } = reads.get(id)!;
    const rollups = [...all].filter(
      (read) => fields[read]?.type === 'rollup' && !isFormula(fields[read])
    );
    if (rollups.some((read) => !sources.has(read))) {
      unavailable.push(id);
      continue;
    }
    sources.set(id, {
      key: getKey(id),
      rollups: rollups.flatMap((read) => sources.get(read)!.rollups),
      formula: {
        expression: field.expression!,
        resultType: getFormulaType(field),
        ...(isCycle(id) ? { error: 'cycle' } : parsed),
      },
    });
  }
};

/**
 * The rollups and formulas of a database, those that can be worked out and the
 * others.
 */
export const sortRollups = (
  database: { rootId: string; fields: Fields },
  getDatabase: (
    id: string
  ) => { type: string; rootId: string; fields?: Fields } | null | undefined
) => {
  const sources = new Map<string, CalculatedSource>();
  const unavailable: string[] = [];
  for (const field of Object.values(database.fields)) {
    if (field.type !== 'rollup') continue;
    const source = getRollupSource(field, database.fields);
    if (!source) continue;
    if (
      canReadRollupSource(
        source,
        database.rootId,
        getDatabase(source.databaseId)
      )
    )
      sources.set(field.id, {
        key: getRollupKey(source),
        rollups: [source],
        rollup: source,
      });
    else unavailable.push(field.id);
  }
  addFormulas(database.fields, sources, unavailable);
  return { sources, unavailable };
};

/**
 * The result of a formula for one row. `results` holds the rollups of the row
 * and the formulas that come before this one.
 */
export const calculateFormula = (
  { tree, error, resultType }: FormulaSource,
  fields: Fields,
  record: { name: string; fields: Readonly<Record<string, FieldValue>> },
  results: StoredResults
): CalculatedValue => {
  if (!tree) return { error: error ?? 'syntax' };
  try {
    const value = runFormula(tree, (id) => {
      if (id === SpecialId.Name) return record.name || null;
      const field = fields[id];
      if (!field) throw new FormulaError('field');
      if (field.type !== 'rollup')
        return readFormulaInput(field, record.fields);
      const result = results[id]?.[1] ?? null;
      if (isErrorValue(result)) throw new FormulaError(result.error);
      return isFormula(field) && getFormulaType(field) === 'date'
        ? FormulaDate.read(result as string | null)
        : result;
    });
    return readFormulaResult(value, resultType);
  } catch (caught) {
    if (caught instanceof FormulaError) return { error: caught.code };
    throw caught;
  }
};

/**
 * What the rollups of a row show. `isChanged` says whether a row or a database
 * has a change that the saved results do not take into account. Nothing is
 * calculated here: an old result is only told from a current one.
 */
export const readRollupCells = (
  sources: ReadonlyMap<string, CalculatedSource>,
  databaseId: string,
  record: { id: string; fields: Readonly<Record<string, FieldValue>> },
  stored: StoredResults | undefined,
  isChanged: (id: string) => boolean
): Record<string, RollupCell> => {
  const isRowChanged = isChanged(databaseId) || isChanged(record.id);
  return Object.fromEntries(
    [...sources].map(([fieldId, source]) => {
      const result = stored?.[fieldId];
      const isKnown = result?.[0] === source.key;
      return [
        fieldId,
        {
          value: isKnown ? result[1] : null,
          isCalculating:
            !isKnown ||
            isRowChanged ||
            source.rollups.some(
              (rollup) =>
                isChanged(rollup.databaseId) ||
                getRelatedIds(record.fields[rollup.relationFieldId]).some(
                  isChanged
                )
            ),
        },
      ];
    })
  );
};

/** What an export writes where a result is not ready. An old one looks current. */
export const readRollupAnswer = (
  answer: RollupAnswer | undefined
): number | string | boolean | undefined =>
  answer?.status === 'calculating'
    ? 'Calculating'
    : answer?.status === 'error'
      ? answer.error
      : (answer?.value ?? undefined);

/** A result as an export or an agent gets it, with the settings behind it. */
export type RollupAnswer = (
  | { status: 'ready'; value: number | string | boolean | null }
  | { status: 'error'; error: string }
  | { status: 'calculating' }
) &
  (
    | {
        aggregation: RollupAggregation;
        relationFieldId: string;
        targetFieldId: string | null;
      }
    | { expression: string; resultType: FormulaResultType }
  );

export const getRollupAnswer = (
  { value, isCalculating }: RollupCell,
  { rollup, formula }: CalculatedSource
): RollupAnswer => ({
  ...(isCalculating
    ? { status: 'calculating' as const }
    : isErrorValue(value)
      ? { status: 'error' as const, error: getErrorText(value) }
      : { status: 'ready' as const, value }),
  ...(rollup
    ? {
        aggregation: rollup.aggregation,
        relationFieldId: rollup.relationFieldId,
        targetFieldId: rollup.targetFieldId,
      }
    : { expression: formula.expression, resultType: formula.resultType }),
});
