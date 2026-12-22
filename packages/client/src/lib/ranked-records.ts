import type { IR } from '@tanstack/db';
import { Kysely, RawBuilder, sql } from 'kysely';

import type {
  SelectNode,
  WorkspaceDatabaseSchema,
} from '@colanode/client/databases';
import type { RankedRecordsQueryInput } from '@colanode/client/queries/records/ranked-records';
import type { LocalRecordNode } from '@colanode/client/types';
import { FieldAttributes, SpecialId } from '@colanode/core';

import { cachedNodeOutsideChat } from './chat-policy';
import { mapNode } from './mappers';
import { activityNodesSql } from './record-activity';
import {
  buildOptionRanks,
  buildRecordComparator,
  isOptionSortedFieldType,
} from './record-sorting';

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

const fieldProperty = (
  fieldId: string,
  property: 'type' | 'value'
): SqlExpression => {
  if (/^[A-Za-z0-9_-]+$/.test(fieldId))
    return sql`json_extract(n.attributes, ${'$.fields.' + fieldId + '.' + property})`;
  return sql`(SELECT json_extract(f.value, ${'$.' + property}) FROM json_each(n.attributes, '$.fields') f WHERE f.key = ${fieldId})`;
};

const fieldValue = (fieldId: string) => fieldProperty(fieldId, 'value');

function reference(path: (string | number)[]): SqlExpression {
  const keys = path[0] === 'nodes' ? path.slice(1) : path;
  if (keys.length === 1 && Object.hasOwn(columns, String(keys[0])))
    return sql.ref('n.' + columns[String(keys[0])]);
  if (keys.length === 1 && (keys[0] === 'name' || keys[0] === 'databaseId'))
    return sql`json_extract(n.attributes, ${'$.' + keys[0]})`;
  if (keys.length === 3 && keys[0] === 'fields' && keys[2] === 'value')
    return fieldValue(String(keys[1]));
  throw new Error('Unsupported record filter reference');
}

// Compile only expressions with matching SQL semantics. Text pattern matching
// uses JavaScript's Unicode case folding; evaluate it in the bounded scan below.
function sqlExpression(expression: Expression): SqlExpression | undefined {
  if (expression.type === 'ref') return reference(expression.path);
  if (expression.type === 'val') {
    const value = expression.value;
    // SQLite adapters accept numeric booleans, including the desktop adapter.
    return sql`${Array.isArray(value) ? JSON.stringify(value) : typeof value === 'boolean' ? Number(value) : (value ?? null)}`;
  }
  if (expression.type !== 'func') return undefined;
  const args = expression.args.map(sqlExpression);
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

function necessaryFilter(expression: Expression): SqlExpression {
  const exact = sqlExpression(expression);
  if (exact) return exact;
  if (expression.type === 'func' && expression.name === 'and')
    return sql`(${sql.join(expression.args.map(necessaryFilter), sql` AND `)})`;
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
        field.type
      )
    );
  });

function optionRank(field: FieldAttributes): SqlExpression {
  const ranks = Object.fromEntries(
    buildOptionRanks('options' in field ? field.options : undefined)
  );
  const value = fieldValue(field.id);
  const kind = fieldProperty(field.id, 'type');
  const first = sql`CASE WHEN ${kind} = 'string_array' THEN json_extract(${value}, '$[0]')
    WHEN ${kind} = 'string' THEN ${value} ELSE NULL END`;
  return sql`(SELECT o.value FROM json_each(${JSON.stringify(ranks)}) o WHERE o.key = ${first})`;
}

function nativeOrder(
  input: RankedRecordsQueryInput,
  fields: Record<string, FieldAttributes>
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
            : fieldValue(field.id);
      keys.push(sql`${key} ${direction} NULLS FIRST`);
    }
  }
  return sql.join([...keys, sql`n.id ASC`]);
}

const SCAN_BATCH = 256;

// SQLite orders and limits option ranks directly. For a compound sort with
// locale-aware text or array comparisons, use the existing comparator on
// bounded batches inside the worker and retain only the requested prefix.
// A Unicode pattern filter similarly never sends an unfiltered page to UI.
export async function fetchRankedRecords(
  database: Kysely<WorkspaceDatabaseSchema>,
  input: RankedRecordsQueryInput,
  chatEnabled: boolean
): Promise<LocalRecordNode[]> {
  if (!Number.isSafeInteger(input.limit) || input.limit < 1)
    throw new Error('Invalid record page size');
  const fields = Object.fromEntries(
    input.fields.map((field) => [field.id, field])
  );
  const exact = sqlExpression(input.predicate);
  const filter = exact ?? necessaryFilter(input.predicate);
  const ordered = !input.manualOrder?.length && hasNativeOrder(input, fields);
  const policy =
    chatEnabled === false
      ? sql`AND ${cachedNodeOutsideChat(sql.ref('n.id'))}`
      : sql``;
  const from = sql`FROM ${sql.raw(activityNodesSql)} n
    WHERE n.type = 'record' AND json_extract(n.attributes, '$.databaseId') = ${input.databaseId}
      AND ${filter} ${policy} ${input.keyword ? sql`AND instr(lower(json_extract(n.attributes, '$.name')), lower(${input.keyword})) > 0` : sql``}`;
  if (ordered && exact) {
    const result = await sql<SelectNode>`SELECT n.* ${from}
      ORDER BY ${nativeOrder(input, fields)} LIMIT ${input.limit}`.execute(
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
    let prefix: LocalRecordNode[] = [];
    let after: string | undefined;
    let bucketFilter: SqlExpression = sql`1 = 1`;
    const primary = input.sorts[0];
    const field = primary && fields[primary.fieldId];
    // Before locale-aware secondary sorting, SQL can discard whole later
    // option groups. Keep all rows in the group that intersects the limit.
    if (
      !input.manualOrder?.length &&
      exact &&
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
      const { rows } = await sql<SelectNode>`SELECT n.* ${from}
        AND ${bucketFilter} ${cursor} ORDER BY n.id ASC LIMIT ${SCAN_BATCH}`.execute(
        trx
      );
      const batch = rows.map((row) => mapNode(row) as LocalRecordNode);
      const matches = exact
        ? batch
        : batch.filter((row) => evaluate(input.predicate, row) === true);
      prefix = prefix.concat(matches).sort(compare).slice(0, input.limit);
      if (batch.length < SCAN_BATCH) return prefix;
      after = batch[batch.length - 1]!.id;
    }
  });
}
