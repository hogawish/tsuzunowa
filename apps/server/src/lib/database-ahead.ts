import { sql, type RawBuilder, type SqlBool, type Transaction } from 'kysely';

import {
  databaseAheadByteLimit,
  isStringArray,
  SpecialId,
  type DatabaseAheadInput,
  type DatabaseAheadNode,
  type DatabaseAheadOutput,
  type DatabaseAheadRows,
  type DatabaseViewFieldFilterAttributes,
  type DatabaseViewFilterAttributes,
  type DatabaseViewSortAttributes,
  type FieldAttributes,
} from '@colanode/core';
import { encodeState, mergeUpdates } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';
import { canSyncRoot } from '@colanode/server/lib/groups';
import type { WorkspaceContext } from '@colanode/server/types/api';

type Fields = Record<string, FieldAttributes>;
type Condition = RawBuilder<SqlBool>;

const NOTHING: DatabaseAheadOutput = { nodes: [], rowCount: 0, hasMore: false };

/**
 * The part of a database a reader has on screen, ahead of the space's stream.
 *
 * The stream hands a space out in revision order, so on a new device the rows
 * at the top of a table can be the last to arrive, and only the server knows
 * which rows those are. This answers with them as whole nodes. The stream and
 * its cursor are untouched: it still delivers every one of these updates, and
 * the device skips those it already holds.
 */
export const readDatabaseAhead = async (
  workspace: WorkspaceContext,
  input: DatabaseAheadInput
): Promise<DatabaseAheadOutput> => {
  return database
    .transaction()
    .setIsolationLevel('repeatable read')
    .setAccessMode('read only')
    .execute(async (trx) => {
      // Check membership, root and rows against the same snapshot.
      const node = await trx
        .selectFrom('nodes')
        .select(['root_id', 'attributes'])
        .where('id', '=', input.databaseId)
        .where('workspace_id', '=', workspace.id)
        .where('type', '=', 'database')
        .executeTakeFirst();
      if (!node || node.attributes.type !== 'database') return NOTHING;

      // The gate the sync stream itself puts on a root.
      const rootId = node.root_id;
      if (!(await canSyncRoot(workspace.id, workspace.user.id, rootId, trx)))
        return NOTHING;

      const fields = node.attributes.fields;
      const ids: string[] = [];
      if (input.definition)
        ids.push(...(await findDefinition(trx, workspace.id, input)));

      let rowIds: string[] = [];
      if (input.rows) {
        rowIds = await findRows(
          trx,
          { workspace, rootId, databaseId: input.databaseId, fields },
          input.rows
        );
      }
      const limit = input.rows?.limit ?? 0;
      const page = rowIds.slice(0, limit);
      ids.push(...page);

      return {
        nodes: await readNodes(trx, workspace.id, rootId, ids),
        rowCount: page.length,
        hasMore: rowIds.length > limit,
      };
    });
};

/** The database, its ancestors outermost first, and the view it opens on. */
const findDefinition = async (
  trx: Transaction<DatabaseSchema>,
  workspaceId: string,
  { databaseId, definition }: DatabaseAheadInput
): Promise<string[]> => {
  const ancestors = await trx
    .selectFrom('node_paths')
    .select('ancestor_id')
    .where('descendant_id', '=', databaseId)
    .where('workspace_id', '=', workspaceId)
    .orderBy('level', 'desc')
    .execute();

  const views = trx
    .selectFrom('nodes')
    .select('id')
    .where('parent_id', '=', databaseId)
    .where('workspace_id', '=', workspaceId)
    .where('type', '=', 'database_view');
  const named =
    definition?.viewId &&
    (await views.where('id', '=', definition.viewId).executeTakeFirst());
  // An inline view belongs to one block on a page, so it is never the one a
  // database opens on by itself.
  const view =
    named ||
    (await views
      .where(sql<SqlBool>`(attributes->>'inline') is distinct from 'true'`)
      .orderBy(sql`attributes->>'index' collate "C"`)
      .orderBy('id')
      .executeTakeFirst());

  const ids = ancestors.map((row) => row.ancestor_id);
  if (!ids.includes(databaseId)) ids.push(databaseId);
  return view ? [...ids, view.id] : ids;
};

/** One more than was asked for, when there is one, to tell whether to go on. */
const findRows = async (
  trx: Transaction<DatabaseSchema>,
  scope: {
    workspace: WorkspaceContext;
    rootId: string;
    databaseId: string;
    fields: Fields;
  },
  rows: DatabaseAheadRows
): Promise<string[]> => {
  if (rows.include?.length === 0) return [];
  const conditions = rows.filters
    .map((filter) => buildFilter(filter, scope.fields, scope.workspace.user.id))
    .filter((condition) => condition !== null);

  let query = trx
    .selectFrom('nodes as n')
    // Writing in a record's body counts as updating the record.
    .leftJoin('documents as d', 'd.id', 'n.id')
    .select('n.id')
    .where('n.workspace_id', '=', scope.workspace.id)
    .where('n.parent_id', '=', scope.databaseId)
    .where('n.root_id', '=', scope.rootId)
    .where('n.type', '=', 'record')
    .where(chatPolicyAllowsNode(sql.ref('n.id'), sql.ref('n.workspace_id')));
  if (rows.include)
    query = query.where(sql<SqlBool>`n.id = any(${rows.include}::text[])`);
  if (rows.exclude?.length)
    query = query.where(sql<SqlBool>`n.id <> all(${rows.exclude}::text[])`);
  for (const condition of conditions) query = query.where(condition);
  for (const sort of rows.sorts) {
    const order = buildSort(sort, scope.fields, rows.locale);
    if (order) query = query.orderBy(order);
  }

  const found = await query
    .orderBy(sql`n.id collate "C"`)
    .offset(rows.offset)
    .limit(rows.limit + 1)
    .execute();
  return found.map((row) => row.id);
};

const readNodes = async (
  trx: Transaction<DatabaseSchema>,
  workspaceId: string,
  rootId: string,
  ids: string[]
): Promise<DatabaseAheadNode[]> => {
  if (ids.length === 0) return [];
  const nodes = await trx
    .selectFrom('nodes as n')
    .leftJoin('documents as d', 'd.id', 'n.id')
    .select([
      'n.id',
      'n.revision',
      'n.created_at',
      'n.created_by',
      'n.updated_at',
      'n.updated_by',
      'd.id as document_id',
    ])
    .where('n.id', 'in', ids)
    .where('n.workspace_id', '=', workspaceId)
    .where('n.root_id', '=', rootId)
    .execute();
  const updates = await trx
    .selectFrom('node_updates')
    .select(['node_id', 'data'])
    .where('node_id', 'in', ids)
    .where('workspace_id', '=', workspaceId)
    .where('root_id', '=', rootId)
    // The same check the node update stream applies.
    .where(
      chatPolicyAllowsNode(
        sql.ref('node_updates.node_id'),
        sql.ref('node_updates.workspace_id')
      )
    )
    .orderBy('revision', 'asc')
    .execute();

  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  const updatesById = new Map<string, Uint8Array[]>();
  for (const { node_id, data } of updates) {
    const list = updatesById.get(node_id);
    if (list) list.push(data);
    else updatesById.set(node_id, [data]);
  }

  const result: DatabaseAheadNode[] = [];
  let bytes = 0;
  // In the order asked for, so what does not fit is what is furthest down.
  for (const id of ids) {
    const node = nodesById.get(id);
    const data = updatesById.get(id);
    if (!node || !data) continue;
    const state = encodeState(mergeUpdates(data));
    bytes += state.length;
    if (bytes > databaseAheadByteLimit) break;
    result.push({
      id,
      rootId,
      revision: node.revision.toString(),
      state,
      hasDocument: node.document_id !== null,
      createdAt: node.created_at.toISOString(),
      createdBy: node.created_by,
      updatedAt: node.updated_at?.toISOString() ?? null,
      updatedBy: node.updated_by,
    });
  }
  return result;
};

/*
 * What follows chooses rows the way the client does (`use-records-query` and
 * `record-sorting`). The client filters and sorts whatever it holds again, so
 * a difference here costs a reader some waiting, never a wrong table.
 */

const text = (expression: RawBuilder<unknown>) =>
  sql<string>`(${expression}) collate "C"`;

// The form the client keeps dates in, and compares them as text in.
const isoDate = (expression: RawBuilder<unknown>) =>
  text(
    sql`to_char(${expression} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`
  );

const bodyIsLater = sql<SqlBool>`coalesce(d.updated_at, d.created_at) > coalesce(n.updated_at, n.created_at)`;
const updatedAt = sql`greatest(coalesce(n.updated_at, n.created_at), coalesce(d.updated_at, d.created_at))`;
const updatedBy = sql`case when ${bodyIsLater} then coalesce(d.updated_by, d.created_by) else coalesce(n.updated_by, n.created_by) end`;

const fieldText = (fieldId: string) =>
  sql`n.attributes->'fields'->${fieldId}::text->>'value'`;
// A stored JSON null is an empty cell, like a missing one.
const fieldJson = (fieldId: string) =>
  sql`nullif(n.attributes->'fields'->${fieldId}::text->'value', 'null'::jsonb)`;
const fieldArray = (fieldId: string) =>
  sql`(case jsonb_typeof(${fieldJson(fieldId)}) when 'array' then ${fieldJson(fieldId)} else '[]'::jsonb end)`;

const isMissing = (value: RawBuilder<unknown>): Condition =>
  sql<SqlBool>`(${value}) is null`;
const negate = (condition: Condition): Condition =>
  sql<SqlBool>`not (${condition})`;

const buildFilter = (
  filter: DatabaseViewFilterAttributes,
  fields: Fields,
  userId: string
): Condition | null => {
  if (filter.type === 'field') return buildFieldFilter(filter, fields, userId);

  const conditions = filter.filters
    .map((nested) => buildFieldFilter(nested, fields, userId))
    .filter((condition) => condition !== null);
  if (conditions.length === 0) return null;
  // One side of an "or" that cannot be read could match anything.
  if (filter.operator === 'or' && conditions.length < filter.filters.length)
    return null;
  return sql<SqlBool>`(${sql.join(
    conditions,
    filter.operator === 'or' ? sql` or ` : sql` and `
  )})`;
};

const buildFieldFilter = (
  filter: DatabaseViewFieldFilterAttributes,
  fields: Fields,
  userId: string
): Condition | null => {
  if (filter.fieldId === SpecialId.Name)
    return buildTextFilter(filter, sql`n.attributes->>'name'`);
  const field = fields[filter.fieldId];
  if (!field) return null;

  switch (field.type) {
    case 'boolean': {
      const value = fieldText(field.id);
      if (filter.operator === 'is_true') return sql<SqlBool>`${value} = 'true'`;
      if (filter.operator === 'is_false')
        return sql<SqlBool>`(${value}) is distinct from 'true'`;
      return null;
    }
    case 'collaborator':
      if (filter.operator === 'is_me' || filter.operator === 'is_not_me')
        return buildArrayFilter(
          {
            ...filter,
            operator: filter.operator === 'is_me' ? 'is_in' : 'is_not_in',
            value: [userId],
          },
          field.id
        );
      return buildArrayFilter(filter, field.id);
    case 'multi_select':
    case 'relation':
      return buildArrayFilter(filter, field.id);
    case 'select':
      return buildOneOfFilter(filter, fieldText(field.id), userId);
    case 'created_by':
      return buildOneOfFilter(filter, sql`n.created_by`, userId);
    case 'updated_by':
      return buildOneOfFilter(filter, updatedBy, userId);
    case 'created_at':
      return buildDateFilter(filter, isoDate(sql`n.created_at`));
    case 'updated_at':
      return buildDateFilter(filter, isoDate(updatedAt));
    case 'date':
      return buildDateFilter(filter, text(fieldText(field.id)));
    case 'number':
      return buildNumberFilter(filter, fieldJson(field.id));
    case 'email':
    case 'phone':
    case 'text':
    case 'url':
      return buildTextFilter(filter, fieldText(field.id));
    default:
      return null;
  }
};

const buildEmptyFilter = (
  filter: DatabaseViewFieldFilterAttributes,
  value: RawBuilder<unknown>
): Condition | null => {
  if (filter.operator === 'is_empty') return isMissing(value);
  if (filter.operator === 'is_not_empty') return negate(isMissing(value));
  return null;
};

const buildTextFilter = (
  filter: DatabaseViewFieldFilterAttributes,
  value: RawBuilder<unknown>
): Condition | null => {
  const empty = buildEmptyFilter(filter, value);
  if (empty) return empty;
  if (typeof filter.value !== 'string' || filter.value === '') return null;

  const like = (pattern: string) =>
    sql<SqlBool>`(${value}) ilike ${pattern}::text`;
  switch (filter.operator) {
    case 'is_equal_to':
      return sql<SqlBool>`(${value}) = ${filter.value}::text`;
    case 'is_not_equal_to':
      return sql<SqlBool>`(${value}) <> ${filter.value}::text`;
    case 'contains':
      return like(`%${filter.value}%`);
    case 'does_not_contain':
      return negate(like(`%${filter.value}%`));
    case 'starts_with':
      return like(`${filter.value}%`);
    case 'ends_with':
      return like(`%${filter.value}`);
    default:
      return null;
  }
};

const COMPARISONS: Record<string, RawBuilder<unknown>> = {
  is_equal_to: sql`=`,
  is_not_equal_to: sql`<>`,
  is_greater_than: sql`>`,
  is_after: sql`>`,
  is_less_than: sql`<`,
  is_before: sql`<`,
  is_greater_than_or_equal_to: sql`>=`,
  is_on_or_after: sql`>=`,
  is_less_than_or_equal_to: sql`<=`,
  is_on_or_before: sql`<=`,
};

const buildNumberFilter = (
  filter: DatabaseViewFieldFilterAttributes,
  value: RawBuilder<unknown>
): Condition | null => {
  const empty = buildEmptyFilter(filter, value);
  if (empty) return empty;
  const comparison = COMPARISONS[filter.operator];
  if (!comparison || typeof filter.value !== 'number') return null;
  // Compared as JSON, so a cell holding something else fails no cast.
  return sql<SqlBool>`(${value}) ${comparison} ${JSON.stringify(filter.value)}::jsonb`;
};

const buildDateFilter = (
  filter: DatabaseViewFieldFilterAttributes,
  value: RawBuilder<unknown>
): Condition | null => {
  const empty = buildEmptyFilter(filter, value);
  if (empty) return empty;
  const comparison = COMPARISONS[filter.operator];
  if (!comparison || typeof filter.value !== 'string') return null;
  const date = new Date(filter.value);
  if (Number.isNaN(date.getTime())) return null;
  return sql<SqlBool>`${value} ${comparison} ${date.toISOString().split('T')[0]}::text`;
};

const buildOneOfFilter = (
  filter: DatabaseViewFieldFilterAttributes,
  value: RawBuilder<unknown>,
  userId: string
): Condition | null => {
  const empty = buildEmptyFilter(filter, value);
  if (empty) return empty;
  if (filter.operator === 'is_me')
    return sql<SqlBool>`(${value}) = ${userId}::text`;
  if (filter.operator === 'is_not_me')
    return sql<SqlBool>`(${value}) <> ${userId}::text`;
  if (!isStringArray(filter.value) || filter.value.length === 0) return null;
  const matches = sql<SqlBool>`(${value}) = any(${filter.value}::text[])`;
  return filter.operator === 'is_in' ? matches : negate(matches);
};

const buildArrayFilter = (
  filter: DatabaseViewFieldFilterAttributes,
  fieldId: string
): Condition | null => {
  const value = fieldArray(fieldId);
  const empty = sql<SqlBool>`jsonb_array_length(${value}) = 0`;
  if (filter.operator === 'is_empty') return empty;
  if (filter.operator === 'is_not_empty') return negate(empty);
  if (!isStringArray(filter.value) || filter.value.length === 0) return null;
  const matches = sql<SqlBool>`${value} ?| ${filter.value}::text[]`;
  if (filter.operator === 'is_in') return matches;
  return filter.operator === 'is_not_in' ? negate(matches) : null;
};

const buildSort = (
  sort: DatabaseViewSortAttributes,
  fields: Fields,
  locale: string | undefined
): RawBuilder<unknown> | null => {
  const direction = sort.direction === 'desc' ? sql`desc` : sql`asc`;
  // Empty cells stay at the head whichever way a column is sorted, except
  // for options, where they stay at the end.
  const first = (value: RawBuilder<unknown>) =>
    sql`${value} ${direction} nulls first`;
  const collation = locale?.toLowerCase().startsWith('ja')
    ? sql`collate "ja-x-icu"`
    : sql`collate "und-x-icu"`;
  const words = (value: RawBuilder<unknown>) =>
    first(sql`(${value}) ${collation}`);

  if (sort.fieldId === SpecialId.Name) return words(sql`n.attributes->>'name'`);
  const field = fields[sort.fieldId];
  if (!field) return null;

  switch (field.type) {
    case 'created_at':
      return first(sql`n.created_at`);
    case 'updated_at':
      return first(updatedAt);
    case 'created_by':
      return first(text(sql`n.created_by`));
    case 'updated_by':
      return first(text(updatedBy));
    case 'boolean':
    case 'number':
      return first(fieldJson(field.id));
    case 'select':
    case 'multi_select': {
      const options = Object.values(field.options ?? {})
        .sort((a, b) =>
          a.index !== b.index
            ? a.index < b.index
              ? -1
              : 1
            : a.id < b.id
              ? -1
              : 1
        )
        .map((option) => option.id);
      const value =
        field.type === 'select'
          ? fieldText(field.id)
          : sql`${fieldArray(field.id)}->>0`;
      return sql`array_position(${options}::text[], ${value}) ${direction} nulls last`;
    }
    default:
      return words(fieldText(field.id));
  }
};
