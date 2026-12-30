import { Kysely, RawBuilder, sql } from 'kysely';

import type { WorkspaceDatabaseSchema } from '@colanode/client/databases';
import {
  type DatabaseNode,
  FieldAttributes,
  getRelatedIds,
  getRollupKey,
  getRollupSource,
  readRollupCells,
  RollupResults,
  sortRollups,
  type StoredResults,
} from '@colanode/core';

import { cachedNodeOutsideChat } from './chat-policy';
import { mapNode } from './mappers';

type Db = Kysely<WorkspaceDatabaseSchema>;

/*
 * The server calculates the rollups and formulas. What it sent is only looked
 * up here, and told from results that a change has made out of date.
 */

const readDatabases = async (
  database: Db,
  ids: readonly string[],
  chatEnabled: boolean | undefined
) => {
  const rows = await database
    .selectFrom('nodes as n')
    .selectAll('n')
    .where('n.id', 'in', [...new Set(ids)])
    .$if(chatEnabled === false, (query) =>
      query.where(cachedNodeOutsideChat(sql.ref('n.id')))
    )
    .execute();
  return new Map(
    rows
      .map(mapNode)
      .flatMap((node) =>
        node.type === 'database'
          ? [[node.id, node as DatabaseNode] as const]
          : []
      )
  );
};

/**
 * Related databases that are not on this device, such as one inside something
 * archived. The server saves results only of rollups that it can work out, so
 * one with the present settings says all that has to be known of its database.
 */
const readMissingDatabases = async (
  database: Db,
  databaseId: string,
  known: { rootId: string; fields: Readonly<Record<string, FieldAttributes>> },
  isHere: (id: string) => boolean
) => {
  const missing = new Map<
    string,
    { type: string; rootId: string; fields: Record<string, FieldAttributes> }
  >();
  for (const field of Object.values(known.fields)) {
    const source =
      field.type === 'rollup' ? getRollupSource(field, known.fields) : null;
    if (!source || isHere(source.databaseId)) continue;
    const { rows } = await sql<{ found: number }>`SELECT EXISTS (
        SELECT 1 FROM nodes n JOIN record_results r ON r.record_id = n.id
        WHERE n.parent_id = ${databaseId} AND n.type = 'record'
          AND json_extract(r.data, ${
            '$.' + JSON.stringify(field.id) + '[0]'
          }) = ${getRollupKey(source)}
      ) AND NOT EXISTS (SELECT 1 FROM nodes WHERE id = ${source.databaseId})
      AND NOT EXISTS (SELECT 1 FROM tombstones WHERE id = ${source.databaseId})
      AS found`.execute(database);
    if (!rows[0]?.found) continue;
    const target = missing.get(source.databaseId) ?? {
      type: 'database',
      rootId: known.rootId,
      fields: {},
    };
    missing.set(source.databaseId, target);
    const id = source.targetFieldId;
    if (id) target.fields[id] = { id, type: 'number', name: '', index: '' };
  }
  return missing;
};

const readSources = async (
  database: Db,
  databaseId: string,
  fields: Readonly<Record<string, FieldAttributes>> | undefined,
  chatEnabled: boolean | undefined
) => {
  const node = (await readDatabases(database, [databaseId], chatEnabled)).get(
    databaseId
  );
  if (!node) return null;
  const known = { rootId: node.rootId, fields: fields ?? node.fields };
  const targets = await readDatabases(
    database,
    Object.values(known.fields).flatMap((field) =>
      field.type === 'relation' && field.databaseId ? [field.databaseId] : []
    ),
    chatEnabled
  );
  const missing = await readMissingDatabases(
    database,
    databaseId,
    known,
    (id) => targets.has(id)
  );
  return {
    rootId: node.rootId,
    ...sortRollups(known, (id) => targets.get(id) ?? missing.get(id)),
  };
};

export type Rollups = {
  /**
   * The last result of each calculated field that can be worked out, for the row
   * `n`. An error is no value.
   */
  sql: ReadonlyMap<string, RawBuilder<unknown>>;
};

/** Rollups as filters and sorts read them. */
export const readRollups = async (
  database: Db,
  databaseId: string,
  fields: Readonly<Record<string, FieldAttributes>>,
  chatEnabled: boolean | undefined
): Promise<Rollups> => {
  if (!Object.values(fields).some((field) => field.type === 'rollup'))
    return { sql: new Map() };
  const read = await readSources(database, databaseId, fields, chatEnabled);
  return {
    sql: new Map(
      [...(read?.sources ?? [])].map(([fieldId, source]) => {
        const path = '$.' + JSON.stringify(fieldId);
        // A result of earlier settings is none of the present ones.
        return [
          fieldId,
          sql`(SELECT CASE json_type(r.data, ${path + '[1]'}) WHEN 'object' THEN NULL
              ELSE json_extract(r.data, ${path + '[1]'}) END
            FROM record_results r WHERE r.record_id = n.id
              AND json_extract(r.data, ${path + '[0]'}) = ${source.key})`,
        ];
      })
    ),
  };
};

const readProgress = async (database: Db, rootId: string) => {
  const progress = await database
    .selectFrom('result_progress')
    .selectAll()
    .where('root_id', '=', rootId)
    .executeTakeFirst();
  const cursor = await database
    .selectFrom('cursors')
    .select(sql<string>`cast(value as text)`.as('value'))
    .where('key', '=', `${rootId}.node.tombstones`)
    .executeTakeFirst();
  return {
    nodeRevision: progress?.node_revision ?? '-1',
    // Whether something was deleted that the results do not know of yet.
    hasNewDeletions:
      BigInt(cursor?.value ?? '0') >
      BigInt(progress?.tombstone_revision ?? '-1'),
  };
};

/** Which of these have a change that the results do not take into account. */
const findChanged = async (
  database: Db,
  rootId: string,
  ids: readonly string[]
) => {
  const { nodeRevision, hasNewDeletions } = await readProgress(
    database,
    rootId
  );
  const named = sql`(SELECT value FROM json_each(${JSON.stringify(ids)}))`;
  const nodes = await sql<{ id: string; changed: number }>`
    SELECT n.id, CAST(n.server_revision AS INTEGER) > CAST(${nodeRevision} AS INTEGER)
      OR EXISTS (SELECT 1 FROM node_updates u WHERE u.node_id = n.id) AS changed
    FROM nodes n WHERE n.id IN ${named}
  `.execute(database);
  const changed = new Set(
    nodes.rows.flatMap((row) => (row.changed ? [row.id] : []))
  );
  const deleted = await sql<{ id: string }>`
    SELECT id FROM tombstones WHERE id IN ${named}
      AND id NOT IN (SELECT id FROM nodes)
  `.execute(database);
  for (const row of deleted.rows) changed.add(row.id);
  if (hasNewDeletions) {
    const present = new Set(nodes.rows.map((row) => row.id));
    for (const id of ids) if (!present.has(id)) changed.add(id);
  }
  return changed;
};

export const fetchRollups = async (
  database: Db,
  databaseId: string,
  recordIds: readonly string[],
  chatEnabled: boolean | undefined
): Promise<RollupResults> => {
  const read = await readSources(database, databaseId, undefined, chatEnabled);
  if (!read) return { values: {}, unavailable: [] };
  const { sources, unavailable, rootId } = read;
  if (sources.size === 0) return { values: {}, unavailable };

  const { rows } = await sql<{
    id: string;
    attributes: string;
    data: string | null;
  }>`
    SELECT n.id, n.attributes, r.data
    FROM nodes n LEFT JOIN record_results r ON r.record_id = n.id
    WHERE n.id IN (SELECT value FROM json_each(${JSON.stringify(recordIds)}))
      AND n.type = 'record' AND n.parent_id = ${databaseId}
  `.execute(database);
  const records = rows.map((row) => ({
    id: row.id,
    fields: JSON.parse(row.attributes).fields ?? {},
    stored: row.data ? (JSON.parse(row.data) as StoredResults) : undefined,
  }));
  const ids = new Set([databaseId, ...records.map((record) => record.id)]);
  for (const source of [...sources.values()].flatMap(
    ({ rollups }) => rollups
  )) {
    ids.add(source.databaseId);
    for (const record of records)
      for (const id of getRelatedIds(record.fields[source.relationFieldId]))
        ids.add(id);
  }
  const changed = await findChanged(database, rootId, [...ids]);
  return {
    unavailable,
    values: Object.fromEntries(
      records.map((record) => [
        record.id,
        readRollupCells(sources, databaseId, record, record.stored, (id) =>
          changed.has(id)
        ),
      ])
    ),
  };
};

/**
 * Whether any result of these rollups may be out of date, on screen or not. A
 * view that sorts or filters by one can then have rows in the wrong place.
 */
export const isAnyRollupChanging = async (
  database: Db,
  databaseId: string,
  fieldIds: readonly string[],
  chatEnabled: boolean | undefined
): Promise<boolean> => {
  const read = await readSources(database, databaseId, undefined, chatEnabled);
  const sources = [...(read?.sources ?? [])].filter(([id]) =>
    fieldIds.includes(id)
  );
  if (!read || sources.length === 0) return false;
  const { nodeRevision, hasNewDeletions } = await readProgress(
    database,
    read.rootId
  );
  if (hasNewDeletions) return true;
  const databaseIds = JSON.stringify([
    databaseId,
    ...sources.flatMap(([, { rollups }]) =>
      rollups.map((source) => source.databaseId)
    ),
  ]);
  const inDatabases = sql`(n.parent_id IN (SELECT value FROM json_each(${databaseIds}))
      OR n.id IN (SELECT value FROM json_each(${databaseIds})))`;
  const unknown = sql.join(
    sources.map(
      ([fieldId, source]) =>
        sql`json_extract(r.data, ${
          '$.' + JSON.stringify(fieldId) + '[0]'
        }) IS NOT ${source.key}`
    ),
    sql` OR `
  );
  const { rows } = await sql<{ changing: number }>`SELECT
    EXISTS (SELECT 1 FROM node_updates u JOIN nodes n ON n.id = u.node_id
      WHERE ${inDatabases})
    OR EXISTS (SELECT 1 FROM tombstones t
      WHERE json_extract(t.data, '$.parent_id') IN (
        SELECT value FROM json_each(${databaseIds}))
      AND NOT EXISTS (SELECT 1 FROM nodes n WHERE n.id = t.id))
    OR EXISTS (SELECT 1 FROM nodes n WHERE ${inDatabases}
      AND CAST(n.server_revision AS INTEGER) > CAST(${nodeRevision} AS INTEGER))
    OR EXISTS (SELECT 1 FROM nodes n
      LEFT JOIN record_results r ON r.record_id = n.id
      WHERE n.parent_id = ${databaseId} AND n.type = 'record' AND (${unknown}))
    AS changing`.execute(database);
  return !!rows[0]?.changing;
};
