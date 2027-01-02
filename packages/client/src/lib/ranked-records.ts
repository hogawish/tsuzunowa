import type { IR } from '@tanstack/db';
import { Kysely, RawBuilder, sql } from 'kysely';

import type {
  SelectNode,
  WorkspaceDatabaseSchema,
} from '@colanode/client/databases';
import type {
  MatchingRecord,
  MatchingRecordsQueryInput,
} from '@colanode/client/queries/records/matching-records';
import type { RankedRecordsQueryInput } from '@colanode/client/queries/records/ranked-records';
import type { LocalRecordNode } from '@colanode/client/types';
import {
  FieldAttributes,
  FieldValue,
  getShownType,
  SpecialId,
} from '@colanode/core';

import { cachedNodeOutsideChat } from './chat-policy';
import { mapNode } from './mappers';
import { activityNodesSql } from './record-activity';
import { fieldPropertySql } from './record-field-sql';
import {
  buildOptionRanks,
  buildRecordComparator,
  isOptionSortedFieldType,
} from './record-sorting';
import { readRollups, type Rollups } from './rollups';

type Expression = IR.BasicExpression;
type SqlExpression = RawBuilder<unknown>;

const columns: Record<string, string> = {
  id: 'id',
  type: 'type',
  parentId: 'parent_id',
  rootId: 'root_id',
  createdAt: 'created_at',
  createdBy: 'created_by',
  updatedAt: 'updated_at',
  updatedBy: 'updated_by',
};

type RollupValues = Rollups['sql'];

const fieldValue = (fieldId: string, rollups?: RollupValues) =>
  rollups?.get(fieldId) ?? fieldPropertySql('n', fieldId, 'value');

function reference(
  path: (string | number)[],
  rollups: RollupValues
): SqlExpression {
  const keys = path[0] === 'nodes' ? path.slice(1) : path;
  if (keys.length === 1 && Object.hasOwn(columns, String(keys[0])))
    return sql.ref('n.' + columns[String(keys[0])]);
  if (keys.length === 1 && (keys[0] === 'name' || keys[0] === 'databaseId'))
    return sql`json_extract(n.attributes, ${'$.' + keys[0]})`;
  if (keys.length === 3 && keys[0] === 'fields' && keys[2] === 'value')
    return fieldValue(String(keys[1]), rollups);
  throw new Error('Unsupported record filter reference');
}

// Compile only expressions with matching SQL semantics. Text pattern matching
// uses JavaScript's Unicode case folding; evaluate it in the bounded scan below.
function sqlExpression(
  expression: Expression,
  rollups: RollupValues
): SqlExpression | undefined {
  if (expression.type === 'ref') return reference(expression.path, rollups);
  if (expression.type === 'val') {
    const value = expression.value;
    // SQLite adapters accept numeric booleans, including the desktop adapter.
    return sql`${Array.isArray(value) ? JSON.stringify(value) : typeof value === 'boolean' ? Number(value) : (value ?? null)}`;
  }
  if (expression.type !== 'func') return undefined;
  const args = expression.args.map((arg) => sqlExpression(arg, rollups));
  if (args.some((arg) => arg === undefined)) return undefined;
  const [left, right] = args as SqlExpression[];
  switch (expression.name) {
    case 'eq':
      return sql`(${left} = ${right})`;
    case 'gt':
      return sql`(${left} > ${right})`;
    case 'gte':
      return sql`(${left} >= ${right})`;
    case 'lt':
      return sql`(${left} < ${right})`;
    case 'lte':
      return sql`(${left} <= ${right})`;
    case 'and':
      return sql`(${sql.join(args as SqlExpression[], sql` AND `)})`;
    case 'or':
      return sql`(${sql.join(args as SqlExpression[], sql` OR `)})`;
    case 'not':
      return sql`(NOT ${left})`;
    case 'isNull':
    case 'isUndefined':
      return sql`(${left} IS NULL)`;
    case 'coalesce':
      return sql`coalesce(${sql.join(args as SqlExpression[])})`;
    case 'length':
      // A field changed from text to tags can retain the old string. The
      // worker evaluator handles both text and arrays without parsing a scalar
      // as JSON or counting its characters as array elements.
      return undefined;
    case 'in':
      return expression.args[1]?.type === 'val' &&
        Array.isArray(expression.args[1].value)
        ? sql`(${left} IN (SELECT value FROM json_each(${right})))`
        : undefined;
    default:
      return undefined;
  }
}

function necessaryFilter(
  expression: Expression,
  rollups: RollupValues
): SqlExpression {
  const exact = sqlExpression(expression, rollups);
  if (exact) return exact;
  if (expression.type === 'func' && expression.name === 'and')
    return sql`(${sql.join(
      expression.args.map((arg) => necessaryFilter(arg, rollups)),
      sql` AND `
    )})`;
  return sql`1 = 1`;
}

// The same three-valued predicates used by the live view, including Unicode
// pattern matches. The fallback is evaluated only inside the local DB worker.
function evaluate(expression: Expression, row: LocalRecordNode): unknown {
  if (expression.type === 'val') return expression.value;
  if (expression.type === 'ref') {
    const path =
      expression.path[0] === 'nodes'
        ? expression.path.slice(1)
        : expression.path;
    return path.reduce<unknown>(
      (value, key) =>
        value == null ? value : (value as Record<string, unknown>)[key],
      row
    );
  }
  if (expression.type !== 'func') throw new Error('Unsupported record filter');
  const values = expression.args.map((arg) => evaluate(arg, row));
  const [a, b] = values;
  switch (expression.name) {
    case 'and':
      return values.includes(false)
        ? false
        : values.some((v) => v == null)
          ? null
          : true;
    case 'or':
      return values.includes(true)
        ? true
        : values.some((v) => v == null)
          ? null
          : false;
    case 'not':
      return a == null ? null : !a;
    case 'isNull':
      return a === null;
    case 'isUndefined':
      return a === undefined;
    case 'coalesce':
      return values.find((v) => v != null);
    case 'length':
      return typeof a === 'string' || Array.isArray(a) ? a.length : 0;
    case 'in':
      return a == null ? null : Array.isArray(b) && b.includes(a);
    case 'ilike':
    case 'like': {
      if (a == null || b == null) return null;
      if (typeof a !== 'string' || typeof b !== 'string') return false;
      const value = expression.name === 'ilike' ? a.toLowerCase() : a;
      const pattern = expression.name === 'ilike' ? b.toLowerCase() : b;
      const escaped = pattern
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replace(/%/g, '.*')
        .replace(/_/g, '.');
      return new RegExp('^' + escaped + '$', 's').test(value);
    }
    case 'eq':
      return a == null || b == null ? null : a === b;
    case 'gt':
      return a == null || b == null ? null : (a as number) > (b as number);
    case 'gte':
      return a == null || b == null ? null : (a as number) >= (b as number);
    case 'lt':
      return a == null || b == null ? null : (a as number) < (b as number);
    case 'lte':
      return a == null || b == null ? null : (a as number) <= (b as number);
    default:
      throw new Error('Unsupported record filter operation');
  }
}

const hasNativeOrder = (
  input: RankedRecordsQueryInput,
  fields: Record<string, FieldAttributes>
) =>
  input.sorts.every((sort) => {
    if (sort.fieldId === SpecialId.Name) return false;
    const field = fields[sort.fieldId];
    return (
      !field ||
      isOptionSortedFieldType(field.type) ||
      ['number', 'boolean', 'date', 'created_at', 'updated_at'].includes(
        getShownType(field)
      )
    );
  });

function optionRank(field: FieldAttributes): SqlExpression {
  const ranks = Object.fromEntries(
    buildOptionRanks('options' in field ? field.options : undefined)
  );
  const value = fieldValue(field.id);
  const kind = fieldPropertySql('n', field.id, 'type');
  const first = sql`CASE WHEN ${kind} = 'string_array' THEN json_extract(${value}, '$[0]')
    WHEN ${kind} = 'string' THEN ${value} ELSE NULL END`;
  return sql`(SELECT o.value FROM json_each(${JSON.stringify(ranks)}) o WHERE o.key = ${first})`;
}

function nativeOrder(
  input: RankedRecordsQueryInput,
  fields: Record<string, FieldAttributes>,
  rollups: RollupValues
): SqlExpression {
  const keys: SqlExpression[] = [];
  for (const sort of input.sorts) {
    const field = fields[sort.fieldId];
    if (!field) continue;
    const direction = sort.direction === 'desc' ? sql`DESC` : sql`ASC`;
    if (isOptionSortedFieldType(field.type)) {
      const rank = optionRank(field);
      keys.push(sql`${rank} ${direction} NULLS LAST`);
    } else {
      const key =
        field.type === 'created_at'
          ? sql.ref('n.created_at')
          : field.type === 'updated_at'
            ? sql.ref('n.updated_at')
            : fieldValue(field.id, rollups);
      keys.push(sql`${key} ${direction} NULLS FIRST`);
    }
  }
  return sql.join([...keys, sql`n.id ASC`]);
}

const refersTo = (expression: Expression, fieldId: string): boolean =>
  expression.type === 'ref'
    ? expression.path.includes(fieldId)
    : expression.type === 'func' &&
      expression.args.some((arg) => refersTo(arg, fieldId));

/** A result as SQLite gives it, which has numbers in place of true and false. */
const readShownValue = (
  field: FieldAttributes,
  value: unknown
): FieldValue | undefined =>
  typeof value === 'string'
    ? { type: 'string', value }
    : typeof value !== 'number'
      ? undefined
      : getShownType(field) === 'boolean'
        ? { type: 'boolean', value: value !== 0 }
        : { type: 'number', value };

const SCAN_BATCH = 256;

/** The rows of a database that fit the filter and the search of a view. */
const selectMatching = async (
  database: Kysely<WorkspaceDatabaseSchema>,
  input: Omit<MatchingRecordsQueryInput, 'type'>,
  chatEnabled: boolean | undefined
) => {
  const fields = Object.fromEntries(
    input.fields.map((field) => [field.id, field])
  );
  const available = await readRollups(
    database,
    input.databaseId,
    fields,
    chatEnabled
  );
  // One that cannot be worked out is empty, whatever a row may hold for it.
  const rollups = new Map(
    input.fields.flatMap((field) =>
      field.type === 'rollup'
        ? [[field.id, available.sql.get(field.id) ?? sql`NULL`]]
        : []
    )
  );
  const exact = sqlExpression(input.predicate, rollups);
  const filter = exact ?? necessaryFilter(input.predicate, rollups);
  const policy =
    chatEnabled === false
      ? sql`AND ${cachedNodeOutsideChat(sql.ref('n.id'))}`
      : sql``;
  const from = sql`FROM ${sql.raw(activityNodesSql)} n
    WHERE n.type = 'record' AND json_extract(n.attributes, '$.databaseId') = ${input.databaseId}
      AND ${filter} ${policy} ${input.keyword ? sql`AND instr(lower(json_extract(n.attributes, '$.name')), lower(${input.keyword})) > 0` : sql``}`;
  return { fields, rollups, isExact: exact !== undefined, from };
};

/**
 * Reads a row together with the rollups that a comparator or a text filter
 * needs. The row itself is returned without them, because a row is written
 * back whole when somebody edits it.
 */
const createRollupReader = (
  fields: Record<string, FieldAttributes>,
  computed: [string, SqlExpression][]
) => ({
  columns: computed.map(
    ([, value], index) => sql`, ${value} AS ${sql.ref('rollup_' + index)}`
  ),
  read: (row: SelectNode & Record<string, unknown>) => {
    const node = mapNode(row) as LocalRecordNode;
    if (!computed.length) return { node, view: node };
    const values = { ...node.fields };
    computed.forEach(([id], index) => {
      const value = row['rollup_' + index];
      const shown = readShownValue(fields[id]!, value);
      if (shown) values[id] = shown;
      else delete values[id];
    });
    return { node, view: { ...node, fields: values } };
  },
});

/**
 * Names every row a view matches, however many the table on screen has read.
 * It uses the filter of the table itself, so both always mean the same rows.
 */
export async function fetchMatchingRecords(
  database: Kysely<WorkspaceDatabaseSchema>,
  input: Omit<MatchingRecordsQueryInput, 'type'>,
  chatEnabled: boolean | undefined
): Promise<MatchingRecord[]> {
  const { fields, rollups, isExact, from } = await selectMatching(
    database,
    input,
    chatEnabled
  );
  if (isExact) {
    const { rows } = await sql<MatchingRecord>`SELECT n.id,
      coalesce(json_extract(n.attributes, '$.name'), '') AS name,
      json_extract(n.attributes, '$.locked') AS locked, n.created_by AS createdBy ${from} ORDER BY n.id ASC`.execute(
      database
    );
    return rows.map(({ locked, ...row }) =>
      locked ? { ...row, locked: true } : row
    );
  }

  const { columns, read } = createRollupReader(
    fields,
    [...rollups].filter(([id]) => refersTo(input.predicate, id))
  );
  return database.transaction().execute(async (trx) => {
    const found: MatchingRecord[] = [];
    let after = '';
    for (;;) {
      const { rows } = await sql<
        SelectNode & Record<string, unknown>
      >`SELECT n.* ${sql.join(columns, sql``)} ${from}
        AND n.id > ${after} ORDER BY n.id ASC LIMIT ${SCAN_BATCH}`.execute(trx);
      for (const row of rows) {
        const { node, view } = read(row);
        if (evaluate(input.predicate, view) === true)
          found.push({
            id: node.id,
            name: node.name,
            createdBy: node.createdBy,
            ...(node.locked ? { locked: true } : {}),
          });
      }
      if (rows.length < SCAN_BATCH) return found;
      after = rows[rows.length - 1]!.id;
    }
  });
}

// SQLite orders and limits option ranks directly. For a compound sort with
// locale-aware text or array comparisons, use the existing comparator on
// bounded batches inside the worker and retain only the requested prefix.
// A Unicode pattern filter similarly never sends an unfiltered page to UI.
export function fetchRankedRecords(
  database: Kysely<WorkspaceDatabaseSchema>,
  input: RankedRecordsQueryInput,
  chatEnabled: boolean | undefined
): Promise<LocalRecordNode[]>;
export function fetchRankedRecords(
  database: Kysely<WorkspaceDatabaseSchema>,
  input: RankedRecordsQueryInput,
  chatEnabled: boolean | undefined,
  idsOnly: true
): Promise<string[]>;
export async function fetchRankedRecords(
  database: Kysely<WorkspaceDatabaseSchema>,
  input: RankedRecordsQueryInput,
  chatEnabled: boolean | undefined,
  idsOnly = false
): Promise<LocalRecordNode[] | string[]> {
  if (!Number.isSafeInteger(input.limit) || input.limit < 1)
    throw new Error('Invalid record page size');
  const { fields, rollups, isExact, from } = await selectMatching(
    database,
    input,
    chatEnabled
  );
  const ordered = !input.manualOrder?.length && hasNativeOrder(input, fields);
  if (ordered && isExact) {
    if (idsOnly) {
      const result = await sql<{ id: string }>`SELECT n.id ${from}
        ORDER BY ${nativeOrder(input, fields, rollups)}`.execute(database);
      return result.rows.map((row) => row.id);
    }
    const result = await sql<SelectNode>`SELECT n.* ${from}
      ORDER BY ${nativeOrder(input, fields, rollups)} LIMIT ${input.limit}`.execute(
      database
    );
    return result.rows.map((row) => mapNode(row) as LocalRecordNode);
  }

  return database.transaction().execute(async (trx) => {
    const compare = buildRecordComparator(
      input.sorts,
      fields,
      input.manualOrder
    );
    const { columns, read } = createRollupReader(
      fields,
      [...rollups].filter(
        ([id]) =>
          input.sorts.some((sort) => sort.fieldId === id) ||
          (!isExact && refersTo(input.predicate, id))
      )
    );
    let prefix: ReturnType<typeof read>[] = [];
    let after: string | undefined;
    let bucketFilter: SqlExpression = sql`1 = 1`;
    const primary = input.sorts[0];
    const field = primary && fields[primary.fieldId];
    // Before locale-aware secondary sorting, SQL can discard whole later
    // option groups. Keep all rows in the group that intersects the limit.
    if (
      !idsOnly &&
      !input.manualOrder?.length &&
      isExact &&
      primary &&
      field &&
      isOptionSortedFieldType(field.type)
    ) {
      const rank = optionRank(field);
      const direction = primary.direction === 'desc' ? sql`DESC` : sql`ASC`;
      const { rows } = await sql<{
        rank: number | null;
      }>`SELECT ${rank} AS rank ${from}
        ORDER BY rank ${direction} NULLS LAST LIMIT 1 OFFSET ${input.limit - 1}`.execute(
        trx
      );
      const boundary = rows[0]?.rank;
      if (boundary != null)
        bucketFilter =
          primary.direction === 'desc'
            ? sql`${rank} >= ${boundary}`
            : sql`${rank} <= ${boundary}`;
    }
    for (;;) {
      const cursor = after === undefined ? sql`` : sql`AND n.id > ${after}`;
      const { rows } = await sql<
        SelectNode & Record<string, unknown>
      >`SELECT n.* ${sql.join(columns, sql``)} ${from}
        AND ${bucketFilter} ${cursor} ORDER BY n.id ASC LIMIT ${SCAN_BATCH}`.execute(
        trx
      );
      const batch = rows.map(read);
      const matches = isExact
        ? batch
        : batch.filter(({ view }) => evaluate(input.predicate, view) === true);
      if (idsOnly) {
        prefix.push(...matches);
        if (batch.length < SCAN_BATCH)
          return prefix
            .sort((a, b) => compare(a.view, b.view))
            .map(({ node }) => node.id);
        after = batch[batch.length - 1]!.node.id;
        continue;
      }
      prefix = prefix
        .concat(matches)
        .sort((a, b) => compare(a.view, b.view))
        .slice(0, input.limit);
      if (batch.length < SCAN_BATCH) return prefix.map(({ node }) => node);
      after = batch[batch.length - 1]!.node.id;
    }
  });
}
