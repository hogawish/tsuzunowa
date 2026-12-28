import {
  FieldAttributes,
  RollupAggregation,
  rollupAggregations,
  RollupFieldAttributes,
} from '../registry/nodes/field';
import { FieldValue } from '../registry/nodes/field-value';

/*
 * The server works out the rollups of every row and saves the results apart from
 * the rows. Devices, exports and agents only read them. Whoever is given a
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

/**
 * Names what a saved result was worked out from. Every row carries it for every
 * rollup, so it is 53 bits of a hash (cyrb53) and not the settings themselves.
 */
export const getRollupKey = (source: RollupSource): string => {
  const text = [
    source.aggregation,
    source.relationFieldId,
    source.databaseId,
    source.targetFieldId ?? '',
  ].join('|');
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

/** The saved results of one row: by field, the key of its settings and the value. */
export type StoredResults = Record<string, [key: string, value: number | null]>;

export type RollupCell = {
  /** Null is a rollup with nothing to show. The last one while calculating. */
  value: number | null;
  /** The value does not take every change into account yet. */
  isCalculating: boolean;
};

/** The rollups of one database, for some of its rows. */
export type RollupResults = {
  /** By row, then by field. */
  values: Record<string, Record<string, RollupCell>>;
  /** Rollups whose rows this reader cannot read, or that lead nowhere. */
  unavailable: string[];
};

/** The rollups of a database, those that can be worked out and the others. */
export const sortRollups = (
  database: { rootId: string; fields: Fields },
  getDatabase: (
    id: string
  ) => { type: string; rootId: string; fields?: Fields } | null | undefined
) => {
  const sources = new Map<string, RollupSource>();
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
      sources.set(field.id, source);
    else unavailable.push(field.id);
  }
  return { sources, unavailable };
};

/**
 * What the rollups of a row show. `isChanged` says whether a row or a database
 * has a change that the saved results do not take into account. Nothing is
 * calculated here: an old result is only told from a current one.
 */
export const readRollupCells = (
  sources: ReadonlyMap<string, RollupSource>,
  databaseId: string,
  record: { id: string; fields: Readonly<Record<string, FieldValue>> },
  stored: StoredResults | undefined,
  isChanged: (id: string) => boolean
): Record<string, RollupCell> => {
  const isRowChanged = isChanged(databaseId) || isChanged(record.id);
  return Object.fromEntries(
    [...sources].map(([fieldId, source]) => {
      const result = stored?.[fieldId];
      const isKnown = result?.[0] === getRollupKey(source);
      return [
        fieldId,
        {
          value: isKnown ? result[1] : null,
          isCalculating:
            !isKnown ||
            isRowChanged ||
            isChanged(source.databaseId) ||
            getRelatedIds(record.fields[source.relationFieldId]).some(
              isChanged
            ),
        },
      ];
    })
  );
};

/** What an export writes where a result is not ready. An old one looks current. */
export const readRollupAnswer = (answer: RollupAnswer | undefined) =>
  answer?.status === 'calculating'
    ? 'Calculating'
    : (answer?.value ?? undefined);

/** A result as an export or an agent gets it, with the settings behind it. */
export type RollupAnswer = {
  /** Left out while it is being calculated. */
  value?: number | null;
  status: 'ready' | 'calculating';
  aggregation: RollupAggregation;
  relationFieldId: string;
  targetFieldId: string | null;
};
