import { Kysely, sql } from 'kysely';

import {
  calculateFormula,
  type CalculatedSource,
  computeRollup,
  type DatabaseNode,
  getRelatedIds,
  findFormulaReads,
  getRollupAnswer,
  getRollupSource,
  isFormula,
  type RecordNode,
  readRollupCells,
  type RollupAnswer,
  type RollupResults,
  type RollupSource,
  sortRollups,
  type StoredResults,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { eventBus } from '@colanode/server/lib/event-bus';
import { mapNode } from '@colanode/server/lib/nodes';

/*
 * Works out the calculated fields of every row, and saves the results apart
 * from the rows.
 *
 * Every save of a node leaves an entry in `node_updates` or `node_tombstones`
 * in its own transaction. Those entries are the queue: `result_progress` holds
 * how far each space has been read. Saving therefore never waits for a
 * calculation, and a server that stops leaves nothing undone, as the position
 * moves only after the results are saved.
 */

type Db = Kysely<DatabaseSchema>;

const ROWS_PER_WRITE = 1000;
const IDS_PER_READ = 5000;
const LOCK_SPACE = 730_093;
const LONGEST_WAIT_FOR_WRITERS = 5000;

const anyOf = (ids: readonly string[]) => sql<string>`any(${ids}::varchar[])`;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function* inParts<T>(items: readonly T[], size: number) {
  for (let offset = 0; offset < items.length; offset += size)
    yield items.slice(offset, offset + size);
}

/** Matches the partial index on nodes. */
const isCalculated = sql<boolean>`n.type = 'database' AND
  jsonb_path_exists(n.attributes,
    '$.fields.* ? (exists(@.relationFieldId) || exists(@.expression))')`;

/** The spaces with changes that their results do not take into account yet. */
export const findChangedSpaces = async (db: Db = database) => {
  const { rows } = await sql<{ root_id: string }>`
    SELECT DISTINCT n.root_id FROM nodes n
    WHERE ${isCalculated} AND NOT EXISTS (
      SELECT 1 FROM result_progress p WHERE p.root_id = n.root_id)
    UNION
    SELECT p.root_id FROM result_progress p
    WHERE p.node_revision < coalesce((
        SELECT max(u.revision) FROM node_updates u
        WHERE u.root_id = p.root_id), 0)
      OR p.tombstone_revision < coalesce((
        SELECT max(t.revision) FROM node_tombstones t
        WHERE t.root_id = p.root_id), 0)
  `.execute(db);
  return rows.map((row) => row.root_id);
};

const readWriters = async (db: Db) => {
  const { rows } = await sql<{ id: string }>`
    SELECT DISTINCT virtualtransaction AS id FROM pg_locks
    WHERE locktype = 'relation' AND mode = 'RowExclusiveLock'
      AND database = (
        SELECT oid FROM pg_database WHERE datname = current_database())
      AND relation IN (
        'node_updates'::regclass, 'node_tombstones'::regclass)
      AND pid <> pg_backend_pid()
  `.execute(db);
  return rows.map((row) => row.id);
};

/**
 * Revisions are handed out before a transaction commits, so a lower one can
 * appear after a higher one. Once everybody who was writing is done, every
 * change up to these revisions can be read. Null if that takes too long. A
 * sequence that was never used names the first revision it will hand out.
 */
const readSettledRevisions = async (db: Db) => {
  const {
    rows: [last],
  } = await sql<{ node: string; tombstone: string }>`
    SELECT n.last_value - (NOT n.is_called)::int AS node,
      t.last_value - (NOT t.is_called)::int AS tombstone
    FROM node_updates_revision_sequence n, node_tombstones_revision_sequence t
  `.execute(db);
  const deadline = Date.now() + LONGEST_WAIT_FOR_WRITERS;
  let writers = await readWriters(db);
  while (writers.length > 0) {
    if (Date.now() > deadline) return null;
    await pause(10);
    const current = new Set(await readWriters(db));
    writers = writers.filter((id) => current.has(id));
  }
  return { node: String(last!.node), tombstone: String(last!.tombstone) };
};

const readDatabases = async (db: Db, rootId: string, ids: string[]) => {
  if (ids.length === 0) return [];
  const rows = await db
    .selectFrom('nodes')
    .selectAll()
    .where('id', '=', anyOf(ids))
    .where('root_id', '=', rootId)
    .where('type', '=', 'database')
    .execute();
  return rows.map(mapNode) as DatabaseNode[];
};

/** A database with calculated fields, and those that can be worked out. */
type Table = {
  id: string;
  rootId: string;
  workspaceId: string;
  fields: DatabaseNode['fields'];
  sources: ReadonlyMap<string, CalculatedSource>;
};

const readTables = async (db: Db, rootId: string): Promise<Table[]> => {
  const { rows } = await sql<{ id: string; workspace_id: string }>`
    SELECT n.id, n.workspace_id FROM nodes n WHERE ${isCalculated} AND n.root_id = ${rootId}
  `.execute(db);
  const nodes = await readDatabases(
    db,
    rootId,
    rows.map((row) => row.id)
  );
  const targetIds = nodes.flatMap((node) =>
    Object.values(node.fields).flatMap((field) =>
      field.type === 'rollup'
        ? (getRollupSource(field, node.fields)?.databaseId ?? [])
        : []
    )
  );
  const known = new Map(
    [...nodes, ...(await readDatabases(db, rootId, targetIds))].map((node) => [
      node.id,
      node,
    ])
  );
  return nodes.map((node) => ({
    id: node.id,
    rootId,
    workspaceId: rows[0]!.workspace_id,
    fields: node.fields,
    sources: sortRollups(node, (id) => known.get(id)).sources,
  }));
};

const relatedIdsSql = (relationFieldId: string) => {
  const value = sql`n.attributes->'fields'->${relationFieldId}::text->'value'`;
  return sql`jsonb_array_elements_text(
    CASE WHEN jsonb_typeof(${value}) = 'array' THEN ${value} ELSE '[]' END)`;
};

/**
 * The rows of a database that a change touches, looked up from the relations as
 * they are now. Nothing remembers which row uses which.
 */
const findAffectedRows = async (
  db: Db,
  { id: tableId, workspaceId, sources }: Table,
  changedRows: ReadonlyMap<string, string>,
  deletedIds: readonly string[]
) => {
  const affected = new Set(
    [...changedRows].flatMap(([id, parentId]) =>
      parentId === tableId ? [id] : []
    )
  );
  const relations = new Map(
    [...sources.values()].flatMap(({ rollups }) =>
      rollups.map((source) => [source.relationFieldId, source.databaseId])
    )
  );
  for (const [relationFieldId, databaseId] of relations) {
    const ids = [
      ...[...changedRows].flatMap(([id, parentId]) =>
        parentId === databaseId ? [id] : []
      ),
      ...deletedIds,
    ];
    if (ids.length === 0) continue;
    // PostgreSQL looks up a long list in a hash table. As a join it guesses the
    // sizes wrong, and compares every row with every id of an import.
    const { rows } = await sql<{ id: string }>`
      SELECT n.id FROM nodes n
      WHERE n.workspace_id = ${workspaceId}
        AND n.parent_id = ${tableId} AND n.type = 'record'
        AND EXISTS (
          SELECT 1 FROM ${relatedIdsSql(relationFieldId)} related(id)
          WHERE related.id = any(${ids}::text[]))
    `.execute(db);
    for (const row of rows) affected.add(row.id);
  }
  return [...affected];
};

const readNumbers = async (
  db: Db,
  { databaseId, targetFieldId }: RollupSource,
  ids: readonly string[]
) => {
  const values = new Map<string, number | undefined>();
  for (const part of inParts(ids, IDS_PER_READ)) {
    const rows = await db
      .selectFrom('nodes')
      .select('id')
      .select(
        sql<unknown>`attributes->'fields'->${targetFieldId ?? ''}::text`.as(
          'value'
        )
      )
      .where('id', '=', anyOf(part))
      .where('type', '=', 'record')
      .where('parent_id', '=', databaseId)
      .execute();
    for (const row of rows) {
      const value = row.value as { type?: string; value?: unknown } | null;
      values.set(
        row.id,
        value?.type === 'number' && typeof value.value === 'number'
          ? value.value
          : undefined
      );
    }
  }
  return values;
};

/** The one place where calculated fields get their values. */
const calculateRows = async (
  db: Db,
  { fields, sources }: Pick<Table, 'fields' | 'sources'>,
  records: readonly RecordNode[]
): Promise<Map<string, StoredResults>> => {
  const results = new Map<string, StoredResults>(
    records.map((record) => [record.id, {}])
  );
  for (const [fieldId, { key, rollup: source, formula }] of sources) {
    if (formula) {
      // The fields it reads come before it.
      for (const record of records) {
        const result = results.get(record.id)!;
        result[fieldId] = [
          key,
          calculateFormula(formula, fields, record, result),
        ];
      }
      continue;
    }
    const related = records.map((record) =>
      getRelatedIds(record.fields[source.relationFieldId])
    );
    const values = await readNumbers(db, source, [...new Set(related.flat())]);
    records.forEach((record, index) => {
      results.get(record.id)![fieldId] = [
        key,
        computeRollup(
          source.aggregation,
          related[index]!.filter((id) => values.has(id)).map((id) =>
            values.get(id)
          )
        ),
      ];
    });
  }
  return results;
};

const saveRows = async (db: Db, table: Table, ids: readonly string[]) => {
  const rows = await db
    .selectFrom('nodes')
    .selectAll()
    .where('id', '=', anyOf(ids))
    .where('parent_id', '=', table.id)
    .where('type', '=', 'record')
    .execute();
  const results = await calculateRows(
    db,
    table,
    rows.map(mapNode) as RecordNode[]
  );
  const entries = [...results].map(([id, data]) => ({ id, data }));
  // A result that is the same as before is not sent to anybody again.
  await sql`
    INSERT INTO record_results AS r (record_id, root_id, workspace_id, data)
    SELECT e.id, ${table.rootId}, ${table.workspaceId}, e.data
    FROM jsonb_to_recordset(${JSON.stringify(entries)}::jsonb)
      AS e(id varchar, data jsonb)
    ON CONFLICT (record_id) DO UPDATE SET
      root_id = excluded.root_id, data = excluded.data,
      revision = nextval('record_results_revision_sequence')
    WHERE (r.root_id, r.data) IS DISTINCT FROM (excluded.root_id, excluded.data)
  `.execute(db);
};

const saveAllRows = async (db: Db, table: Table) => {
  for (let after = ''; ; ) {
    const rows = await db
      .selectFrom('nodes')
      .select('id')
      .where('workspace_id', '=', table.workspaceId)
      .where('parent_id', '=', table.id)
      .where('type', '=', 'record')
      .where('id', '>', after)
      .orderBy('id')
      .limit(ROWS_PER_WRITE)
      .execute();
    if (rows.length === 0) return;
    const ids = rows.map((row) => row.id);
    await saveRows(db, table, ids);
    after = ids.at(-1)!;
  }
};

const calculateLockedSpace = async (db: Db, rootId: string) => {
  const progress = await db
    .selectFrom('result_progress')
    .selectAll()
    .where('root_id', '=', rootId)
    .executeTakeFirst();
  const settled = await readSettledRevisions(db);
  if (!settled) return false;

  const tables = await readTables(db, rootId);
  if (tables.length === 0) {
    await db
      .deleteFrom('record_results')
      .where('root_id', '=', rootId)
      .execute();
    await db
      .deleteFrom('result_progress')
      .where('root_id', '=', rootId)
      .execute();
    return true;
  }

  const changedRows = new Map<string, string>();
  let deletedIds: string[] = [];
  if (progress) {
    const { rows } = await sql<{ id: string; parent_id: string }>`
      SELECT n.id, n.parent_id FROM nodes n
      WHERE n.type IN ('record', 'database') AND n.id IN (
        SELECT u.node_id FROM node_updates u
        WHERE u.root_id = ${rootId}
          AND u.revision > ${progress.node_revision}
          AND u.revision <= ${settled.node})
    `.execute(db);
    for (const row of rows) changedRows.set(row.id, row.parent_id);
    const tombstones = await db
      .selectFrom('node_tombstones')
      .select('id')
      .where('root_id', '=', rootId)
      .where('revision', '>', progress.tombstone_revision)
      .where('revision', '<=', settled.tombstone)
      .execute();
    deletedIds = tombstones.map((row) => row.id);
  }

  const definitions: Record<string, string> = {};
  // Rows compare their own revision with the position. Of a change to anything
  // else they need not hear.
  let isRelevant = !progress || deletedIds.length > 0 || changedRows.size > 0;
  for (const table of tables) {
    const { sources } = table;
    const definition = JSON.stringify(
      [...sources].map(([id, source]) => [id, source.key]).sort()
    );
    definitions[table.id] = definition;
    if (progress?.definitions[table.id] !== definition) {
      isRelevant = true;
      await saveAllRows(db, table);
      continue;
    }
    if (sources.size === 0) continue;
    const ids = await findAffectedRows(db, table, changedRows, deletedIds);
    for (const part of inParts(ids, ROWS_PER_WRITE))
      await saveRows(db, table, part);
  }
  // A row that went to another space has its results there by now.
  if (deletedIds.length > 0)
    await db
      .deleteFrom('record_results')
      .where('record_id', '=', anyOf(deletedIds))
      .where('root_id', '=', rootId)
      .execute();

  await sql`
    INSERT INTO result_progress AS p
      (root_id, workspace_id, node_revision, tombstone_revision, definitions)
    VALUES (${rootId}, ${tables[0]!.workspaceId}, ${settled.node},
      ${settled.tombstone}, ${JSON.stringify(definitions)}::jsonb)
    ON CONFLICT (root_id) DO UPDATE SET
      node_revision = excluded.node_revision,
      tombstone_revision = excluded.tombstone_revision,
      definitions = excluded.definitions,
      revision = CASE WHEN ${isRelevant} THEN excluded.revision
        ELSE p.revision END
  `.execute(db);
  if (isRelevant)
    eventBus.publish({
      type: 'record.results.updated',
      rootId,
      workspaceId: tables[0]!.workspaceId,
    });
  return true;
};

/** Every space with calculated fields. */
export const findCalculatedSpaces = async (db: Db = database) => {
  const { rows } = await sql<{ root_id: string }>`
    SELECT DISTINCT n.root_id FROM nodes n WHERE ${isCalculated}
  `.execute(db);
  return rows.map((row) => row.root_id);
};

/**
 * Brings the results of one space up to date. False if another server is at it,
 * or if a long write has to end first.
 */
export const calculateSpace = async (rootId: string): Promise<boolean> =>
  database.connection().execute(async (db) => {
    // Held by the connection, so it is free again when a server dies. One that
    // loses its power does not close it: PostgreSQL then has to ask.
    await sql`SELECT set_config('tcp_keepalives_idle', '30', false),
      set_config('tcp_keepalives_interval', '10', false),
      set_config('tcp_keepalives_count', '3', false)`.execute(db);
    const {
      rows: [lock],
    } = await sql<{ locked: boolean }>`
      SELECT pg_try_advisory_lock(${LOCK_SPACE}, hashtext(${rootId})) AS locked
    `.execute(db);
    if (!lock?.locked) return false;
    try {
      return await calculateLockedSpace(db, rootId);
    } finally {
      await sql`
        SELECT pg_advisory_unlock(${LOCK_SPACE}, hashtext(${rootId}))
      `.execute(db);
    }
  });

/**
 * The saved results of `records`, rows of `node`, for one reader, and the
 * fields that this reader may be told. `canRead` says whether the reader can
 * read a database. Without that neither a result nor the settings of the rollup
 * are given out, nor those of a formula that uses it, so nobody learns anything
 * about rows they could not open.
 */
export const readResults = async (
  db: Db,
  node: DatabaseNode,
  records: readonly RecordNode[],
  canRead: (databaseId: string) => Promise<boolean>
) => {
  const readable = new Map<string, DatabaseNode | null>();
  const fields = { ...node.fields };
  const hide = ({ id, type, name, index }: (typeof fields)[string]) => {
    fields[id] = { id, type, name, index };
  };
  const hidden = new Set<string>();
  for (const field of Object.values(node.fields)) {
    if (field.type !== 'rollup' || isFormula(field)) continue;
    const relation = field.relationFieldId
      ? node.fields[field.relationFieldId]
      : undefined;
    const databaseId =
      relation?.type === 'relation' ? relation.databaseId : null;
    if (databaseId && !readable.has(databaseId))
      readable.set(
        databaseId,
        (await canRead(databaseId))
          ? ((await readDatabases(db, node.rootId, [databaseId]))[0] ?? null)
          : null
      );
    if (!databaseId || !readable.get(databaseId)) {
      hide(field);
      hidden.add(field.id);
    }
  }
  for (const [id, { all }] of findFormulaReads(node.fields))
    if ([...all].some((read) => hidden.has(read))) hide(node.fields[id]!);
  const { sources, unavailable } = sortRollups(node, (id) => readable.get(id));
  const results: RollupResults = { values: {}, unavailable };
  if (sources.size === 0 || records.length === 0)
    return { fields, results, sources };

  const progress = await db
    .selectFrom('result_progress')
    .select(['node_revision', 'tombstone_revision'])
    .where('root_id', '=', node.rootId)
    .executeTakeFirst();
  const ids = [
    ...new Set([
      node.id,
      ...records.map((record) => record.id),
      ...[...sources.values()]
        .flatMap(({ rollups }) => rollups)
        .flatMap((source) => [
          source.databaseId,
          ...records.flatMap((record) =>
            getRelatedIds(record.fields[source.relationFieldId])
          ),
        ]),
    ]),
  ];
  const changed = new Set<string>();
  const stored = new Map<string, StoredResults>();
  for (const part of inParts(ids, IDS_PER_READ)) {
    const { rows } = await sql<{ id: string }>`
      SELECT id FROM nodes WHERE id = ${anyOf(part)}
        AND revision > ${progress?.node_revision ?? '-1'}
      UNION ALL
      SELECT id FROM node_tombstones WHERE id = ${anyOf(part)}
        AND root_id = ${node.rootId}
        AND revision > ${progress?.tombstone_revision ?? '-1'}
    `.execute(db);
    for (const row of rows) changed.add(row.id);
    const saved = await db
      .selectFrom('record_results')
      .select(['record_id', 'data'])
      .where('record_id', '=', anyOf(part))
      .where('root_id', '=', node.rootId)
      .execute();
    for (const row of saved) stored.set(row.record_id, row.data);
  }
  for (const record of records)
    results.values[record.id] = readRollupCells(
      sources,
      node.id,
      record,
      stored.get(record.id),
      (id) => changed.has(id)
    );
  return { fields, results, sources };
};

/** The calculated fields of one row for an export or an agent. */
export const answerRollups = (
  { results, sources }: Awaited<ReturnType<typeof readResults>>,
  recordId: string
): Record<string, RollupAnswer> =>
  Object.fromEntries(
    [...sources].map(([fieldId, source]) => [
      fieldId,
      getRollupAnswer(results.values[recordId]![fieldId]!, source),
    ])
  );
