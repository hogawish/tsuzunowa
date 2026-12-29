import {
  calculateFormula,
  computeRollup,
  getErrorText,
  getFormulaType,
  generateId,
  getRelatedIds,
  IdType,
  isErrorValue,
  isFormula,
  readExpression,
  SpecialId,
  type CalculatedValue,
  type FieldAttributes,
  type FieldValue,
  type FormulaResultType,
  type RollupAggregation,
  type RollupFieldAttributes,
  type StoredResults,
} from '@colanode/core';

import {
  convertNotionFormula,
  readNotionRowCount,
  type NotionFormulaInput,
  type NotionFormulaProblem,
  type ZeroByZero,
} from './notion-import-formulas';

/*
 * Brings the formulas and rollups of Notion over as columns that go on
 * calculating. An export only has their results, so the settings come from
 * Notion and the results serve to check them: a column is only made when it
 * gives, in every row, what the export shows. A row whose result is not known
 * cannot show that, so one of them is enough to leave the column as text.
 */

/** Why the result of a row is not known. An empty result is a known one. */
export type UnknownResult =
  /** Notion did not give the row, or not this value of it. */
  | 'not-read'
  /** Notion gave the value, but not all of it. */
  | 'incomplete'
  /** It may name a row outside the import, and was left out. */
  | 'withheld';

/** What Notion says about a column, as far as a calculation needs it. */
export type NotionColumnSettings = {
  type: string;
  /** Notion's ID of the column, by which a formula may name it. */
  id?: string;
  expression?: string;
  rollup?: { relation: string; target: string; function: string };
};

export type CalculationRecord = {
  id: string;
  name: string;
  fields: Readonly<Record<string, FieldValue>>;
};

export type CalculationTable = {
  id: string;
  /** The columns that the import makes. */
  fields: readonly FieldAttributes[];
  records: readonly CalculationRecord[];
  /** By the name that Notion gives them. */
  settings: Readonly<Record<string, NotionColumnSettings>>;
  /**
   * Columns whose results came from Notion itself and not from an export: they
   * are not rounded as a format would. With each, the rows whose result is not
   * known, and why.
   */
  unrounded?: ReadonlyMap<string, ReadonlyMap<string, UnknownResult>>;
};

export type CalculationProblem = {
  reason:
    | NotionFormulaProblem['reason']
    /** The import has no results to check against. */
    | 'results'
    /** The results of some rows are not known, so not all can agree. */
    | 'unknown'
    | 'relation'
    | 'aggregation'
    /** What the import would show is not what the export shows. */
    | 'different';
  detail: string;
};

export type Calculation = {
  databaseId: string;
  name: string;
  type: 'formula' | 'rollup';
} & (
  | {
      /** The column of text with the results that Notion had. */
      sourceFieldId: string;
      field: RollupFieldAttributes;
      /** The rows in which it was compared, which is all of them. */
      rows: number;
      problems?: undefined;
    }
  | {
      problems: CalculationProblem[];
      /** How many rows have a result that is not known, by the reason. */
      unknown?: Partial<Record<UnknownResult, number>>;
      /** Set when a row that was compared differs. */
      different?: {
        count: number;
        rows: number;
        examples: { record: string; shown: string; calculated: string }[];
      };
    }
);

const key = (name: string) => name.trim().normalize('NFC');
const decode = (id: string) => {
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
};

/**
 * The columns that a formula can read, by what they are in Notion and which
 * fields hold all of it. A relation can be here as the text of an export, and a
 * number as text because one cell was none.
 */
const inputTypes: Readonly<
  Record<string, [FormulaResultType, ...FieldAttributes['type'][]]>
> = {
  checkbox: ['boolean', 'boolean'],
  created_time: ['date', 'date'],
  date: ['date', 'date'],
  email: ['text', 'email', 'text'],
  last_edited_time: ['date', 'date'],
  number: ['number', 'number'],
  phone_number: ['text', 'phone', 'text'],
  rich_text: ['text', 'text'],
  select: ['text', 'select', 'text'],
  status: ['text', 'select', 'text'],
  url: ['text', 'url', 'text'],
};

const aggregations: Readonly<Record<string, RollupAggregation>> = {
  count: 'count',
  sum: 'sum',
  average: 'average',
  min: 'min',
  max: 'max',
};

// A sign, a currency, digits and a percent sign.
const NUMBER =
  /^([-+]?)([^\d.,\-+%\s]*)\s*(\d[\d,]*(?:\.\d+)?(?:e[-+]?\d+)?)\s*(%?)$/i;

/** Whether a result is the one that the export shows, however it is written. */
export const isShownResult = (
  value: CalculatedValue,
  type: FormulaResultType,
  shown: string,
  readDay: (text: string) => string | undefined,
  /** How many decimals the column shows at most. None if it is not rounded. */
  digits?: number
): boolean => {
  const text = shown.replace(/\r\n?/g, '\n').trim();
  if (isErrorValue(value)) return false;
  if (value === null || value === '') return text === '';
  if (type === 'boolean')
    return (value ? /^(yes|true)$/i : /^(no|false)$/i).test(text);
  if (type === 'date') return readDay(text) === String(value).slice(0, 10);
  if (type === 'text')
    return String(value).replace(/\r\n?/g, '\n').trim() === text;
  const match = NUMBER.exec(text);
  if (!match) return false;
  const [, sign, mark, number, percent] = match;
  const written = Number(number!.replaceAll(',', '')) * (sign === '-' ? -1 : 1);
  const calculated = Number(value) * (percent ? 100 : 1);
  // Whole numbers may be rounded too, but nothing in the export says so unless
  // there is a format around them.
  const isRounded = digits !== undefined && (digits > 0 || !!mark || !!percent);
  return (
    Math.abs(calculated - written) <=
    Math.max(
      Math.abs(calculated) * 1e-12,
      // Notion itself gives twelve decimals at most.
      0.5000001e-12,
      isRounded ? 0.5000001 * 10 ** -digits! : 0
    )
  );
};

const countDecimals = (shown: string) =>
  /\.(\d+)\s*%?$/.exec(shown.trim())?.[1]?.length ?? 0;

const EXAMPLES = 5;

export const planNotionCalculations = (
  tables: readonly CalculationTable[],
  readDay: (text: string) => string | undefined
): Calculation[] => {
  const states = new Map(
    tables.map((table) => {
      const byName = new Map<string, FieldAttributes | null>();
      for (const field of table.fields) {
        const name = key(field.name);
        // Two columns of one name cannot be told apart by it.
        byName.set(name, byName.has(name) ? null : field);
      }
      const names = new Map(
        Object.entries(table.settings).flatMap(([name, { id }]) =>
          id === undefined ? [] : [[decode(id), name] as const]
        )
      );
      return [
        table.id,
        {
          table,
          byName,
          names,
          /** The calculated columns so far, by the name in Notion. */
          made: new Map<string, RollupFieldAttributes>(),
          results: new Map<string, StoredResults>(),
          recordsById: new Map(
            table.records.map((record) => [record.id, record])
          ),
        },
      ] as const;
    })
  );
  type State = typeof states extends Map<string, infer S> ? S : never;

  const getSettings = ({ table }: State, name: string) =>
    Object.entries(table.settings).find(
      ([known]) => key(known) === key(name)
    )?.[1];

  const inputOf = (
    state: State,
    name: string
  ): NotionFormulaInput | undefined => {
    const { byName, made } = state;
    const settings = getSettings(state, name);
    if (settings?.type === 'title')
      return { fieldId: SpecialId.Name, type: 'text' };
    const calculated = made.get(key(name));
    if (calculated)
      return {
        fieldId: calculated.id,
        type: isFormula(calculated) ? getFormulaType(calculated) : 'number',
      };
    const field = byName.get(key(name));
    if (!field || !settings || !Object.hasOwn(inputTypes, settings.type))
      return undefined;
    const [type, ...held] = inputTypes[settings.type]!;
    return held.includes(field.type) ? { fieldId: field.id, type } : undefined;
  };

  const convert = (
    state: State,
    settings: NotionColumnSettings,
    zeroByZero?: ZeroByZero
  ): Partial<RollupFieldAttributes> | { problems: CalculationProblem[] } => {
    const counted =
      settings.type === 'formula'
        ? readNotionRowCount(settings.expression ?? '')
        : undefined;
    const countedName =
      counted?.name ?? (counted?.id && state.names.get(counted.id));
    const isCount =
      !!countedName && getSettings(state, countedName)?.type === 'relation';
    if (settings.type === 'formula' && !isCount) {
      const converted = convertNotionFormula(
        settings.expression ?? '',
        {
          byName: (name) => inputOf(state, name),
          byId: (id) => {
            const name = state.names.get(id);
            return name === undefined ? undefined : inputOf(state, name);
          },
        },
        zeroByZero
      );
      return 'problems' in converted
        ? converted
        : {
            expression: converted.expression,
            resultType: converted.resultType,
          };
    }
    const problem = (reason: CalculationProblem['reason'], detail: string) => ({
      problems: [{ reason, detail }],
    });
    const {
      relation,
      target,
      function: name,
    } = settings.rollup ?? {
      relation: countedName ?? '',
      target: '',
      function: isCount ? 'count' : '',
    };
    if (!Object.hasOwn(aggregations, name)) return problem('aggregation', name);
    const aggregation = aggregations[name]!;
    const from = state.byName.get(key(relation));
    const related =
      from?.type === 'relation' && from.databaseId
        ? states.get(from.databaseId)
        : undefined;
    if (!from || !related) return problem('relation', relation);
    if (aggregation === 'count')
      return { relationFieldId: from.id, aggregation };
    const read = related.byName.get(key(target));
    return read?.type === 'number'
      ? { relationFieldId: from.id, aggregation, targetFieldId: read.id }
      : problem('column', target);
  };

  const calculate = (
    { table }: State,
    field: RollupFieldAttributes,
    fields: Record<string, FieldAttributes>
  ): ((
    record: CalculationRecord,
    results: StoredResults
  ) => CalculatedValue) => {
    if (isFormula(field)) {
      const source = {
        expression: field.expression,
        resultType: getFormulaType(field),
        ...readExpression(field.expression),
      };
      return (record, results) =>
        calculateFormula(source, fields, record, results);
    }
    const relation = table.fields.find(
      ({ id }) => id === field.relationFieldId
    );
    const related =
      relation?.type === 'relation'
        ? states.get(relation.databaseId ?? '')
        : undefined;
    return (record) =>
      computeRollup(
        field.aggregation as RollupAggregation,
        getRelatedIds(record.fields[field.relationFieldId!]).map((id) => {
          const value =
            related?.recordsById.get(id)?.fields[field.targetFieldId ?? ''];
          return value?.type === 'number' ? value.value : undefined;
        })
      );
  };

  const found: Calculation[] = [];
  let left = [...states.values()].flatMap((state) =>
    Object.entries(state.table.settings)
      .filter(([, { expression, rollup }]) => !!expression || !!rollup)
      .map(([name, settings]) => ({ state, name, settings }))
  );
  // A column can only be tried after those it reads.
  for (let isDone = false; !isDone; ) {
    isDone = true;
    const waiting: typeof left = [];
    for (const column of left) {
      const { state, name, settings } = column;
      const converted = convert(state, settings);
      if ('problems' in converted) {
        waiting.push(column);
        continue;
      }
      isDone = false;
      const described = {
        databaseId: state.table.id,
        name,
        type: settings.type as 'formula' | 'rollup',
      };
      const source = state.byName.get(key(name));
      if (source?.type !== 'text') {
        found.push({
          ...described,
          problems: [{ reason: 'results', detail: name }],
        });
        continue;
      }
      const { records } = state.table;
      const shown = records.map(({ fields }) => {
        const text = fields[source.id]?.value;
        return typeof text === 'string' ? text : '';
      });
      const unknown = state.table.unrounded?.get(name);
      const reasons: Partial<Record<UnknownResult, number>> = {};
      for (const { id } of records) {
        const reason = unknown?.get(id);
        if (reason) reasons[reason] = (reasons[reason] ?? 0) + 1;
      }
      const missing = Object.values(reasons).reduce((sum, n) => sum + n, 0);
      const compared = records.length - missing;
      if (compared === 0) {
        found.push({
          ...described,
          problems: [{ reason: 'results', detail: name }],
          ...(missing > 0 && { unknown: reasons }),
        });
        continue;
      }
      const digits = unknown
        ? undefined
        : Math.max(...shown.map(countDecimals));
      const attempt = (settings: Partial<RollupFieldAttributes>) => {
        const field: RollupFieldAttributes = {
          id: generateId(IdType.Field),
          type: 'rollup',
          name,
          index: source.index,
          ...settings,
        };
        const fields = Object.fromEntries(
          [...state.table.fields, ...state.made.values(), field].map((each) => [
            each.id,
            each,
          ])
        );
        const run = calculate(state, field, fields);
        const type = isFormula(field) ? getFormulaType(field) : 'number';
        const values = records.map((record) =>
          run(record, state.results.get(record.id) ?? {})
        );
        const different = records.flatMap(({ id }, row) =>
          unknown?.has(id) ||
          isShownResult(values[row]!, type, shown[row]!, readDay, digits)
            ? []
            : [
                {
                  record: id,
                  shown: shown[row]!,
                  calculated: isErrorValue(values[row])
                    ? getErrorText(values[row])
                    : String(values[row] ?? ''),
                },
              ]
        );
        return { field, values, different };
      };
      let best = attempt(converted);
      for (const zeroByZero of ['zero', 'empty'] as const) {
        if (best.different.length === 0) break;
        const other = convert(state, settings, zeroByZero);
        if ('problems' in other) continue;
        const next = attempt(other);
        if (next.different.length < best.different.length) best = next;
      }
      const { field, values, different } = best;
      if (different.length > 0 || missing > 0) {
        found.push({
          ...described,
          problems: [
            ...(different.length > 0
              ? [
                  {
                    reason: 'different' as const,
                    detail: String(different.length),
                  },
                ]
              : []),
            ...(missing > 0
              ? [{ reason: 'unknown' as const, detail: String(missing) }]
              : []),
          ],
          ...(missing > 0 && { unknown: reasons }),
          ...(different.length > 0 && {
            different: {
              count: different.length,
              rows: compared,
              examples: different.slice(0, EXAMPLES),
            },
          }),
        });
        continue;
      }
      state.made.set(key(name), field);
      for (const [row, { id }] of records.entries())
        state.results.set(id, {
          ...state.results.get(id),
          [field.id]: ['', values[row]!],
        });
      found.push({
        ...described,
        sourceFieldId: source.id,
        field,
        rows: compared,
      });
    }
    left = waiting;
  }
  for (const { state, name, settings } of left)
    found.push({
      databaseId: state.table.id,
      name,
      type: settings.type as 'formula' | 'rollup',
      ...(convert(state, settings) as { problems: CalculationProblem[] }),
    });
  return found;
};
